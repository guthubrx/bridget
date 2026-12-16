//! Adaptation d'identité T3. Aucun lancement ni état de tâche ne dépend de ce module.
use crate::mcp_identity::{IdentityError, ResolvedIdentity};
use crate::t3code_contract::{ServerRuntime, base_dir, read_runtime};
use serde_json::{Value, json};
use std::io::Read;
use std::time::Duration;

const MAX_RESPONSE: u64 = 64 * 1024;
// Même preuve stricte ; budget réseau indépendant de la validité des droits.
const ATTESTATION_HTTP_TIMEOUT_SECS: u64 = 10;
const ATTESTATION_CLEANUP_TIMEOUT_SECS: u64 = 3;
// initialize, initialized, bridget_session, puis fermeture du transport.
// Le client natif doit couvrir toute cette vérification, pas un seul POST.
pub(crate) const ATTESTATION_MAX_BUDGET: Duration =
    Duration::from_secs(3 * ATTESTATION_HTTP_TIMEOUT_SECS + ATTESTATION_CLEANUP_TIMEOUT_SECS);

pub(crate) type SessionProof = bridget_transport::protocol::OriginSessionProof;

pub(crate) fn private_proof() -> Option<bridget_transport::protocol::NativePermissionProof> {
    Some(bridget_transport::protocol::NativePermissionProof {
        endpoint: std::env::var("BRIDGET_T3_MCP_ENDPOINT").ok()?,
        authorization: bridget_transport::protocol::IdentityCredential::new(
            std::env::var("BRIDGET_T3_MCP_AUTHORIZATION").ok()?,
        ),
    })
}

pub(crate) fn reattest(
    proof: &bridget_transport::protocol::NativePermissionProof,
) -> Result<SessionProof, IdentityError> {
    let runtime = read_runtime(&base_dir().map_err(|_| IdentityError::T3SessionUnavailable)?)
        .map_err(|_| IdentityError::T3SessionUnavailable)?;
    let authorization = proof.authorization.expose_for_attestation();
    let url = validate_endpoint(&runtime, &proof.endpoint, authorization)?;
    attest_http(&url, authorization)
}

/// La présence d'une seule variable sélectionne aussi ce chemin : une preuve
/// partielle ou refusée ne doit jamais retomber sur une identité de processus.
pub(crate) fn resolve_current() -> Option<Result<ResolvedIdentity, IdentityError>> {
    let endpoint = std::env::var_os("BRIDGET_T3_MCP_ENDPOINT");
    let authorization = std::env::var_os("BRIDGET_T3_MCP_AUTHORIZATION");
    if endpoint.is_none() && authorization.is_none() {
        return None;
    }
    Some((|| {
        let endpoint = endpoint.and_then(|v| v.into_string().ok()).ok_or(
            IdentityError::T3SessionUnavailableAt(
                "t3_endpoint_missing : variable BRIDGET_T3_MCP_ENDPOINT absente ou non UTF-8",
            ),
        )?;
        let authorization = authorization.and_then(|v| v.into_string().ok()).ok_or(
            IdentityError::T3SessionUnavailableAt(
                "t3_authorization_missing : variable BRIDGET_T3_MCP_AUTHORIZATION absente ou non UTF-8",
            ),
        )?;
        let runtime = read_runtime(&base_dir().map_err(|_| {
            IdentityError::T3SessionUnavailableAt(
                "t3_runtime_unavailable : répertoire T3 introuvable (T3CODE_HOME / HOME)",
            )
        })?)
        .map_err(|_| {
            IdentityError::T3SessionUnavailableAt(
                "t3_runtime_unavailable : server-runtime.json T3 absent, périmé ou illisible",
            )
        })?;
        let url = validate_endpoint(&runtime, &endpoint, &authorization)?;
        let proof = attest_http(&url, &authorization)?;
        // Ne jamais masquer un refus du namespace local (ex. permissions 0600 sur agents.json)
        // en `t3_session_unavailable` : la session T3 vient d'être attestée avec succès.
        let namespace = resolve_t3_namespace()?;
        resolve_binding(&proof.thread_id, &namespace.socket)
    })())
}

fn resolve_t3_namespace() -> Result<crate::environment::Namespace, IdentityError> {
    crate::environment::Namespace::from_environment()
        .map_err(|_| IdentityError::NamespaceConfiguration)
}

fn resolve_binding(
    thread_id: &str,
    socket: &std::path::Path,
) -> Result<ResolvedIdentity, IdentityError> {
    let name = crate::t3code::stable_uuid(thread_id);
    let instance_id = crate::t3code::stable_uuid(&format!("instance:{thread_id}"));
    crate::mcp_identity::auxiliary_registration(&name, &instance_id, socket).map_err(|_| {
        IdentityError::T3SessionUnavailableAt(
            "binding_credential_unavailable : rattachement Bridget local absent ou invalide",
        )
    })?;
    // La preuve locale seule ne suffit pas : le daemon doit reconnaître
    // cette instance maintenant, même pour un outil de diagnostic.
    crate::communication::client::registered_connection(&name, &instance_id, socket)
        .map_err(binding_failure)?;
    Ok(ResolvedIdentity {
        name,
        instance_id,
        delegated_origin: None,
    })
}

fn binding_failure(error: crate::communication::client::ClientError) -> IdentityError {
    use crate::communication::client::ClientError;
    // La vérification précède l'appel métier. Un éventuel envoi antérieur
    // conserve son propre reçu et ne peut pas être déduit de cet échec.
    macro_rules! registration {
        ($cause:literal) => {
            concat!(
                "binding_registration_refused : ", $cause,
                ". Refus avant transmission de cet appel. Vérifiez bridget_status dans ce même fil, ",
                "puis recherchez tout reçu antérieur. Si la mission existe, suivez-la avec bridget_task_status ",
                "et le même task_id. Sinon, après rétablissement du lien et vérification de l’état, ",
                "reprenez la demande avec le même request_id et des paramètres identiques. ",
                "En cas de doute ou de refus persistant, ne recréez pas la mission et signalez le code, ",
                "l’heure et la clé sans secret. Les autres travaux suivent leur propre état."
            )
        };
    }
    macro_rules! transport {
        ($cause:literal) => {
            concat!(
                "binding_transport_unavailable : ", $cause,
                " Échec avant transmission de cet appel, pendant la vérification du lien avec Bridget. ",
                "Vérifiez le retour du lien avec bridget_status. Pour une lecture de mission, ",
                "reprenez bridget_task_status avec le même task_id. Pour un envoi ou un réveil, ",
                "vérifiez d’abord tout reçu antérieur ou la liste des réveils. Gardez les mêmes clés ",
                "et paramètres, ne recréez pas la mission. Aucune révocation de session établie. ",
                "Si le problème persiste, signalez le code et l’heure. Les autres travaux suivent leur propre état."
            )
        };
    }
    IdentityError::T3SessionUnavailableAt(match error {
        ClientError::Technical {
            code: "auxiliary_identity_unproven",
            message,
        } => match message.as_str() {
            "auxiliary_identity_unproven : primary_absent" => {
                "binding_registration_refused : primary_absent : le lien Bridget du fil est absent. Attendez sa reconnexion, puis reprenez la lecture avec bridget_task_status et le même task_id. Une attestation bridget_session ne prouve pas que ce lien est revenu. Si le refus persiste, conservez la demande et signalez ce code ; ne recréez pas la mission."
            }
            "auxiliary_identity_unproven : credential_mismatch" => {
                registration!(
                    "credential_mismatch : la preuve locale ne correspond plus au lien du fil"
                )
            }
            "auxiliary_identity_unproven : instance_mismatch" => {
                registration!("instance_mismatch : le lien appartient à une autre instance")
            }
            "auxiliary_identity_unproven : primary_not_live" => {
                "binding_registration_refused : primary_not_live : le lien du fil n’est plus actif. Attendez sa reconnexion, puis reprenez la lecture avec bridget_task_status et le même task_id. Si le refus persiste, conservez la demande et signalez ce code ; ne recréez pas la mission."
            }
            "auxiliary_identity_unproven : connection_already_registered" => {
                registration!("connection_already_registered : la connexion est déjà enregistrée")
            }
            _ => "binding_registration_refused : le démon refuse le rattachement de cette session",
        },
        ClientError::Technical {
            code: "auxiliary_credential_required",
            ..
        } => "binding_credential_unavailable : rattachement Bridget local absent ou invalide",
        ClientError::Technical {
            code: "daemon_protocol",
            ..
        } => "binding_protocol_invalid : réponse du démon invalide",
        ClientError::Technical {
            code: "daemon_unreachable",
            message,
        } if message == "réponse daemon indisponible : délai de lecture JSONL dépassé" => {
            transport!("Délai de lecture dépassé (binding_read_timeout).")
        }
        _ => transport!("Liaison indisponible, cause précise inconnue."),
    })
}

fn validate_endpoint(
    runtime: &ServerRuntime,
    endpoint: &str,
    authorization: &str,
) -> Result<String, IdentityError> {
    let allowed = [
        format!("http://127.0.0.1:{}/mcp", runtime.port),
        format!("http://localhost:{}/mcp", runtime.port),
        format!("http://[::1]:{}/mcp", runtime.port),
    ];
    let token = authorization.strip_prefix("Bearer ").unwrap_or("");
    if !allowed.iter().any(|value| value == endpoint)
        || !(32..=256).contains(&token.len())
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(IdentityError::T3SessionUnavailable);
    }
    Ok(format!("{}/mcp", runtime.base_url()))
}

fn is_transient_turn_handoff_refusal(error: &IdentityError) -> bool {
    matches!(
        error,
        IdentityError::T3SessionUnavailableAt(detail)
            if detail.starts_with("parent_not_active :")
                || detail.starts_with("permission_attestation_unavailable :")
    )
}

fn attest_with_turn_handoff_retry<F>(
    delays: &[Duration],
    mut attempt: F,
) -> Result<SessionProof, IdentityError>
where
    F: FnMut() -> Result<SessionProof, IdentityError>,
{
    let mut last_err = match attempt() {
        Ok(proof) => return Ok(proof),
        Err(err) => err,
    };
    for &delay in delays {
        if !is_transient_turn_handoff_refusal(&last_err) {
            return Err(last_err);
        }
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
        match attempt() {
            Ok(proof) => return Ok(proof),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
}

fn attest_http_once(url: &str, authorization: &str) -> Result<SessionProof, IdentityError> {
    let mut session_id = None;
    let proof = attest(|body| post(url, authorization, &mut session_id, body));
    // Une session de transport par attestation. Ne jamais conserver le jeton
    // ni accumuler des sessions HTTP lors des appels successifs de la façade.
    if let Some(session_id) = session_id {
        let cleanup = minreq::delete(url)
            .with_header("Authorization", authorization)
            .with_header("MCP-Protocol-Version", "2025-06-18")
            .with_header("Mcp-Session-Id", session_id)
            .with_max_redirects(0)
            .with_timeout(ATTESTATION_CLEANUP_TIMEOUT_SECS)
            .send_lazy()
            .map_err(|_| IdentityError::T3SessionUnavailable)
            .and_then(|response| {
                if (200..300).contains(&response.status_code) {
                    Ok(())
                } else {
                    Err(IdentityError::T3SessionUnavailable)
                }
            });
        // La fermeture du transport ne révoque pas une preuve déjà vérifiée.
        // Le prochain appel refait son attestation ; aucun jeton n'est conservé.
        if cleanup.is_err() {
            eprintln!(
                "bridget_t3_session cleanup=failed attestation_preserved={}",
                proof.is_ok()
            );
        }
    }
    proof
}

fn attest_http(url: &str, authorization: &str) -> Result<SessionProof, IdentityError> {
    // Lors d'un changement automatique de tour T3 (ex. nouvelle ronde), T3 peut renvoyer
    // transitoirement `parent_not_active` ou `permission_attestation_unavailable` pendant
    // quelques centaines de millisecondes. Deux courts reessais bornes (250 ms puis 600 ms)
    // absorbent la transition sans jamais affaiblir le refus strict si T3 refuse encore.
    const HANDOFF_RETRY_DELAYS: [Duration; 2] =
        [Duration::from_millis(250), Duration::from_millis(600)];
    attest_with_turn_handoff_retry(&HANDOFF_RETRY_DELAYS, || {
        attest_http_once(url, authorization)
    })
}

// Ne jamais refléter l'URL, les en-têtes ou le texte libre de la bibliothèque.
fn attestation_transport_error(error: minreq::Error) -> IdentityError {
    use std::io::ErrorKind;
    macro_rules! report {
        ($cause:literal) => {
            IdentityError::T3SessionUnavailableAt(concat!(
                "attestation_transport_unavailable : vérifiez le retour de la session avec bridget_status. ",
                $cause,
                " Pour une délégation, vérifiez tout reçu existant. Si une reprise est nécessaire, ",
                "gardez la même clé et les mêmes paramètres. Si la liaison reste indisponible, ",
                "signalez l’heure et le code au mainteneur. Les travaux indépendants peuvent continuer."
            ))
        };
    }
    match error {
        minreq::Error::IoError(err) => match err.kind() {
            ErrorKind::TimedOut => {
                report!("Délai HTTP dépassé pendant la vérification de cette session.")
            }
            ErrorKind::ConnectionRefused => report!(
                "Vérification de cette session impossible, connexion refusée par le service local."
            ),
            ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
            | ErrorKind::BrokenPipe
            | ErrorKind::UnexpectedEof => {
                report!("Connexion interrompue pendant la vérification de cette session.")
            }
            _ => report!("Échec de la liaison de cette session, cause exacte inconnue."),
        },
        _ => report!("Échange HTTP de cette session impossible, cause exacte inconnue."),
    }
}

fn post(
    url: &str,
    authorization: &str,
    session_id: &mut Option<String>,
    body: &Value,
) -> Result<Value, IdentityError> {
    let denied = || IdentityError::T3SessionUnavailable;
    let mut request = minreq::post(url)
        .with_header("Authorization", authorization)
        .with_header("Accept", "application/json, text/event-stream")
        .with_header("Content-Type", "application/json")
        .with_header("MCP-Protocol-Version", "2025-06-18")
        .with_max_redirects(0)
        .with_timeout(ATTESTATION_HTTP_TIMEOUT_SECS)
        .with_body(body.to_string());
    if let Some(session_id) = session_id.as_ref() {
        request = request.with_header("Mcp-Session-Id", session_id);
    }
    let response = request.send_lazy().map_err(attestation_transport_error)?;
    if !(200..300).contains(&response.status_code) {
        return Err(IdentityError::T3SessionUnavailableAt(
            match response.status_code {
                401 | 403 => {
                    "attestation_http_unauthorized : T3 refuse l’authentification de cette session"
                }
                404 => "attestation_http_not_found : session ou port T3 introuvable",
                _ => "attestation_http_refused : T3 refuse la requête HTTP",
            },
        ));
    }
    if body.get("method").and_then(Value::as_str) == Some("initialize") {
        let mut issued_values = response
            .headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("mcp-session-id"))
            .map(|(_, value)| value);
        let issued = issued_values.next().ok_or_else(denied)?;
        if issued_values.next().is_some() {
            return Err(denied());
        }
        if issued.is_empty()
            || issued.len() > 256
            || !issued
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err(denied());
        }
        *session_id = Some(issued.clone());
    }
    let mut bytes = Vec::new();
    Read::take(response, MAX_RESPONSE + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| attestation_transport_error(err.into()))?;
    if bytes.len() as u64 > MAX_RESPONSE {
        return Err(denied());
    }
    if body.get("id").is_none() && bytes.is_empty() {
        return Ok(Value::Null);
    }
    decode_response(&bytes)
}

fn decode_response(bytes: &[u8]) -> Result<Value, IdentityError> {
    let denied = || IdentityError::T3SessionUnavailable;
    if let Ok(value) = serde_json::from_slice(bytes) {
        return Ok(value);
    }
    // Streamable HTTP peut rendre l'unique réponse sous forme d'événement SSE.
    let text = std::str::from_utf8(bytes).map_err(|_| denied())?;
    let data: Vec<_> = text
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .collect();
    if data.len() != 1 {
        return Err(denied());
    }
    serde_json::from_str(data[0]).map_err(|_| denied())
}

fn attest(
    mut exchange: impl FnMut(&Value) -> Result<Value, IdentityError>,
) -> Result<SessionProof, IdentityError> {
    let denied = || IdentityError::T3SessionUnavailable;
    let init = exchange(
        &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"bridget-session","version":"1"}
        }}),
    )?;
    if init.get("id") != Some(&json!(1))
        || init
            .pointer("/result/protocolVersion")
            .and_then(Value::as_str)
            != Some("2025-06-18")
        || init.get("error").is_some()
    {
        return Err(denied());
    }
    exchange(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
    let response = exchange(
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"bridget_session","arguments":{}}}),
    )?;
    if response.pointer("/result/isError") == Some(&Value::Bool(true)) {
        return Err(attestation_failure(&response));
    }
    if response.get("id") != Some(&json!(2))
        || response.get("error").is_some()
        || response.pointer("/result/isError") == Some(&Value::Bool(true))
    {
        return Err(denied());
    }
    let proof: SessionProof = serde_json::from_value(
        response
            .pointer("/result/structuredContent")
            .cloned()
            .ok_or_else(denied)?,
    )
    .map_err(|_| denied())?;
    proof.validate().map_err(|_| denied())?;
    Ok(proof)
}

fn attestation_failure(response: &Value) -> IdentityError {
    // T3 exposes typed failures in structuredContent or a JSON text block.
    // Never pass through its free-form message, credentials or arbitrary fields.
    let mut values = vec![
        response
            .pointer("/result/structuredContent")
            .cloned()
            .unwrap_or(Value::Null),
    ];
    if let Some(content) = response
        .pointer("/result/content")
        .and_then(Value::as_array)
    {
        for item in content.iter().take(8) {
            if let Some(text) = item
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| s.len() <= 4096)
                && let Ok(value) = serde_json::from_str::<Value>(text)
            {
                values.push(value);
            }
        }
    }
    for value in values {
        match value.get("code").and_then(Value::as_str) {
            Some("permission_attestation_unavailable") => {
                return IdentityError::T3SessionUnavailableAt(
                    "permission_attestation_unavailable : T3 refuse le fait de droits du tour courant (portée : cet appel ; cause : transition de tour ou droits modifiés). Attendez l'activation du tour puis rejouez la lecture (bridget_graph_status / bridget_task_status) ; si cela persiste, vérifiez t3_code.bridget_session sans recréer de mission.",
                );
            }
            Some("parent_not_active") => {
                return IdentityError::T3SessionUnavailableAt(
                    "parent_not_active : ce fournisseur ne possède plus le tour actif (portée : cet appel ; cause : changement ou clôture de tour T3). Attendez l'ouverture du tour actif puis rejouez la lecture avec le même identifiant ; si cela persiste, vérifiez t3_code.bridget_session sans recréer de mission.",
                );
            }
            _ => {}
        }
    }
    IdentityError::T3SessionUnavailableAt(
        "attestation_tool_refused : T3 a refusé l’attestation sans motif reconnu",
    )
}

#[cfg(test)]
#[path = "t3code_mcp_tests.rs"]
mod tests;
