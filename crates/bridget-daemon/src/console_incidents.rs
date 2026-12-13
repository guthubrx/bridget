//! Integration serveur de `@guthubrx/incident-kit@1.5.0` dans la console web Bridget.
//!
//! Fournit le stockage local prive (0700/0600, pieces images separees sans Base64 en JSON),
//! le masquage des secrets, le pont sortant non bloquant (`kairn-incident-bridge-v1`) et
//! l'appairage 1 code (`kairn-incident-pairing-v1`) avec verification Bearer a temps constant.

use crate::console_ui::{ConsoleState, check_private_auth, error_response, json_with_headers};
use axum::Json;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use uuid::Uuid;

pub(crate) const VERSION_INCIDENT_KIT: &str = "1.5.0";
pub(crate) const APP_NAME_INCIDENT_KIT: &str = "bridget";
const PREFIXE_CODE_APPAIRAGE: &str = "kairn_pair_v1.";
const MAX_CLES_BROUILLONS_VUES: usize = 50;

const SOCLE_SECRETS_SRV: &[&str] = &[
    "pass",
    "mdp",
    "motdepasse",
    "password",
    "token",
    "secret",
    "credential",
    "authorization",
    "bearer",
    "api_key",
    "apikey",
    "api-key",
    "refresh",
    "cookie",
    "session",
    "iban",
];

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_iso_utc() -> String {
    let ts = now_unix();
    let (day, _) = crate::convergence_metrics::unix_to_utc_day_month(ts);
    let secs = ts.rem_euclid(86_400);
    format!(
        "{day}T{:02}:{:02}:{:02}Z",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

fn valid_id_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 96
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn tronquer_texte_incident(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    format!("{head}...[+{}]", count - max)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(crate) fn hacher_jeton_entrant(jeton: &str) -> String {
    let digest = Sha256::digest(jeton.as_bytes());
    hex_encode(&digest)
}

fn generer_jeton_service() -> Result<String, String> {
    let mut buf = [0u8; 32];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| "Echec de generation aleatoire du jeton de service.".to_string())?;
    Ok(format!("ik_srv_{}", hex_encode(&buf)))
}

fn is_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn memes_empreintes_temps_constant(a: &str, b: &str) -> bool {
    if !is_sha256_hex(a) || !is_sha256_hex(b) {
        return false;
    }
    let diff = a
        .as_bytes()
        .iter()
        .zip(b.as_bytes().iter())
        .fold(0u8, |acc, (&x, &y)| acc | (x ^ y));
    std::hint::black_box(diff) == 0
}

pub(crate) fn verifier_jeton_entrant_kairn(
    en_tete_auth: Option<&str>,
    reglages: &ReglagesIncidents,
) -> bool {
    let Some(raw) = en_tete_auth else {
        return false;
    };
    let trimmed = raw.trim();
    let jeton = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        trimmed[7..].trim()
    } else {
        trimmed
    };
    if jeton.is_empty() {
        return false;
    }
    let empreinte = hacher_jeton_entrant(jeton);
    memes_empreintes_temps_constant(&empreinte, &reglages.pont_kairn_jeton_entrant_hash)
}

pub(crate) fn masquer_texte_secrets(texte: &str, mots_sup: &[String]) -> String {
    let mut mots: Vec<String> = SOCLE_SECRETS_SRV.iter().map(|s| (*s).to_string()).collect();
    for m in mots_sup {
        let norm = m.trim().to_ascii_lowercase();
        if norm.len() >= 2 && !mots.contains(&norm) {
            mots.push(norm);
        }
    }
    // Passe 1 : "Bearer <token>" -> "Bearer [masque]"
    let mut pass1 = String::with_capacity(texte.len());
    let bytes = texte.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 7 <= bytes.len()
            && texte.is_char_boundary(i)
            && texte.is_char_boundary(i + 6)
            && texte[i..i + 6].eq_ignore_ascii_case("bearer")
            && bytes[i + 6].is_ascii_whitespace()
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let mut j = i + 6;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let val_start = j;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric()
                    || matches!(bytes[j], b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-'))
            {
                j += 1;
            }
            if j > val_start {
                pass1.push_str(&texte[i..val_start]);
                pass1.push_str("[masque]");
                i = j;
                continue;
            }
        }
        let ch = texte[i..].chars().next().unwrap();
        pass1.push(ch);
        i += ch.len_utf8();
    }

    // Passe 2 : paires cle[:=]valeur pour tous les mots-cles sensibles.
    let mut out = String::with_capacity(pass1.len());
    let lower = pass1.to_ascii_lowercase();
    let pbytes = pass1.as_bytes();
    let lbytes = lower.as_bytes();
    let mut idx = 0;
    while idx < pbytes.len() {
        let mut matched_end: Option<usize> = None;
        if pass1.is_char_boundary(idx) {
            let has_open_quote = matches!(pbytes[idx], b'"' | b'\'');
            let key_start = if has_open_quote { idx + 1 } else { idx };
            let boundary_ok = key_start == 0
                || !lbytes[key_start - 1].is_ascii_alphanumeric() && lbytes[key_start - 1] != b'_';
            if boundary_ok && key_start < lbytes.len() {
                for mot in &mots {
                    let mb = mot.as_bytes();
                    if key_start + mb.len() <= lbytes.len()
                        && &lbytes[key_start..key_start + mb.len()] == mb
                    {
                        let mut k = key_start + mb.len();
                        if k < pbytes.len()
                            && ((has_open_quote && pbytes[k] == pbytes[idx])
                                || matches!(pbytes[k], b'"' | b'\''))
                        {
                            k += 1;
                        }
                        while k < pbytes.len() && matches!(pbytes[k], b' ' | b'\t') {
                            k += 1;
                        }
                        if k < pbytes.len() && matches!(pbytes[k], b':' | b'=') {
                            k += 1;
                            while k < pbytes.len() && matches!(pbytes[k], b' ' | b'\t') {
                                k += 1;
                            }
                            if k < pbytes.len() {
                                let val_end = if matches!(pbytes[k], b'"' | b'\'') {
                                    let q = pbytes[k];
                                    let mut v = k + 1;
                                    while v < pbytes.len() && pbytes[v] != q {
                                        v += 1;
                                    }
                                    if v < pbytes.len() { v + 1 } else { v }
                                } else {
                                    let mut v = k;
                                    while v < pbytes.len()
                                        && !pbytes[v].is_ascii_whitespace()
                                        && !matches!(pbytes[v], b',' | b';' | b'&' | b'"' | b'\'')
                                    {
                                        v += 1;
                                    }
                                    v
                                };
                                if val_end > k {
                                    out.push_str(&pass1[idx..k]);
                                    out.push_str("[masque]");
                                    matched_end = Some(val_end);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(next_idx) = matched_end {
            idx = next_idx;
        } else {
            let ch = pass1[idx..].chars().next().unwrap();
            out.push(ch);
            idx += ch.len_utf8();
        }
    }
    out
}

fn is_ipv4_forbidden(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 100 && (64..=127).contains(&b))
}

fn is_ipv6_forbidden(ip: Ipv6Addr) -> bool {
    let g = ip.segments();
    if g[0..5].iter().all(|&x| x == 0) && (g[5] == 0 || g[5] == 0xffff) {
        let ipv4 = Ipv4Addr::new(
            (g[6] >> 8) as u8,
            (g[6] & 0xff) as u8,
            (g[7] >> 8) as u8,
            (g[7] & 0xff) as u8,
        );
        return is_ipv4_forbidden(ipv4);
    }
    if g[0] == 0x2002 {
        let ipv4 = Ipv4Addr::new(
            (g[1] >> 8) as u8,
            (g[1] & 0xff) as u8,
            (g[2] >> 8) as u8,
            (g[2] & 0xff) as u8,
        );
        return is_ipv4_forbidden(ipv4);
    }
    (g[0] == 0x64 && g[1] == 0xff9b)
        || (g[0] == 0x2001 && (g[1] == 0 || g[1] == 0xdb8))
        || (g[0] & 0xfe00) == 0xfc00
        || (g[0] & 0xffc0) == 0xfe80
        || (g[0] & 0xffc0) == 0xfec0
        || (g[0] & 0xff00) == 0xff00
}

pub(crate) fn est_hote_interdit(hostname: &str) -> bool {
    let h = hostname
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string();
    if h.is_empty()
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => is_ipv4_forbidden(v4),
            IpAddr::V6(v6) => is_ipv6_forbidden(v6),
        };
    }
    false
}

fn parse_url_parts(raw: &str) -> Option<(&str, &str, bool)> {
    let (scheme, rest) = raw.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() {
        return None;
    }
    let has_creds = authority.contains('@');
    let host_port = authority.rsplit('@').next()?;
    let host = if host_port.starts_with('[') {
        let end = host_port.find(']')?;
        &host_port[..=end]
    } else {
        host_port.split(':').next()?
    };
    if host.is_empty() || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some((scheme, host, has_creds))
}

pub(crate) fn valider_url_https_publique(brut: &str, libelle: &str) -> Result<String, String> {
    let propre = brut.trim();
    if propre.is_empty() {
        return Ok(String::new());
    }
    if propre.len() > 500 || propre.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("URL {libelle} invalide."));
    }
    let Some((scheme, host, has_creds)) = parse_url_parts(propre) else {
        return Err(format!("URL {libelle} invalide."));
    };
    if !scheme.eq_ignore_ascii_case("https") {
        return Err(format!("L'URL {libelle} doit utiliser le protocole HTTPS."));
    }
    if has_creds {
        return Err(format!(
            "L'URL {libelle} ne doit pas contenir d'identifiants."
        ));
    }
    if est_hote_interdit(host) {
        return Err(format!(
            "L'URL {libelle} ne peut pas cibler une adresse locale ou privee."
        ));
    }
    Ok(propre.trim_end_matches('/').to_string())
}

fn lien_affichable_ou_vide(brut: Option<&str>, max: usize) -> Option<String> {
    let raw = brut?.trim();
    if raw.is_empty() || raw.len() > max || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let (scheme, _, _) = parse_url_parts(raw)?;
    if scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http") {
        Some(raw.to_string())
    } else {
        None
    }
}

pub(crate) fn detecter_mime_octets_magiques(buf: &[u8]) -> Option<&'static str> {
    const PNG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if buf.len() >= 8 && buf[..8] == PNG {
        return Some("image/png");
    }
    if buf.len() >= 3 && buf[0] == 0xff && buf[1] == 0xd8 && buf[2] == 0xff {
        return Some("image/jpeg");
    }
    if buf.len() >= 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn nettoyer_url_contexte(url: Option<&str>, mots_sup: &[String]) -> Option<String> {
    let raw = url?.trim();
    if raw.is_empty() {
        return None;
    }
    let sans_query = raw.split(['?', '#']).next().unwrap_or(raw);
    Some(tronquer_texte_incident(
        &masquer_texte_secrets(sans_query, mots_sup),
        240,
    ))
}

fn url_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PieceJointeIncident {
    pub id: String,
    pub nom: String,
    pub type_mime: String,
    pub taille_octets: usize,
    pub cree_le: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purgee_le: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReponseIncident {
    pub id: String,
    pub auteur_id: String,
    pub auteur_nom: String,
    pub est_equipe: bool,
    pub message: String,
    pub cree_le: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConsoleLogEntry {
    pub niveau: String,
    pub message: String,
    pub t: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ErreurEntry {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub t: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReseauEntry {
    pub methode: String,
    pub chemin: String,
    pub statut: i64,
    pub ms: i64,
    pub t: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilActionEntry {
    #[serde(rename = "type")]
    pub kind: String,
    pub libelle: String,
    pub t: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContexteTechniqueIncident {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ecran: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub navigateur: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub console: Option<Vec<ConsoleLogEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub erreurs: Option<Vec<ErreurEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reseau: Option<Vec<ReseauEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fil_actions: Option<Vec<FilActionEntry>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiaisonRoadmap {
    pub fournisseur: String,
    pub projet_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lot_statut: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lot_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synchronise_le: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrouillonReponseIncident {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cle_idempotence: Option<String>,
    pub message: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lot_titre: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ecran_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preuve_url: Option<String>,
    pub statut: String,
    pub genere_le: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IncidentRecord {
    pub id: String,
    pub numero: String,
    pub version: u64,
    pub titre: String,
    pub description: String,
    pub categorie: String,
    pub priorite: String,
    pub statut: String,
    pub auteur_id: String,
    pub auteur_nom: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contexte: Option<ContexteTechniqueIncident>,
    #[serde(default)]
    pub pieces: Vec<PieceJointeIncident>,
    #[serde(default)]
    pub reponses: Vec<ReponseIncident>,
    pub cree_le: String,
    pub mis_a_jour_le: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clos_le: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub liaison_roadmap: Option<LiaisonRoadmap>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brouillon_reponse: Option<BrouillonReponseIncident>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cles_brouillons_vues: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReglagesIncidents {
    #[serde(default = "default_true")]
    pub collecte_contexte_auto: bool,
    #[serde(default = "default_true")]
    pub capture_ecran_active: bool,
    #[serde(default = "default_retention")]
    pub retention_pieces_jours: u32,
    #[serde(default = "default_taille_mo")]
    pub taille_max_piece_mo: u32,
    #[serde(default = "default_max_pieces")]
    pub max_pieces_par_ticket: u32,
    #[serde(default)]
    pub mots_cles_masques_sup: Vec<String>,
    #[serde(default)]
    pub webhook_alerte: String,
    #[serde(default)]
    pub pont_kairn_actif: bool,
    #[serde(default)]
    pub pont_kairn_url: String,
    #[serde(default)]
    pub pont_kairn_projet_id: String,
    #[serde(default)]
    pub pont_kairn_jeton: String,
    #[serde(default)]
    pub pont_kairn_jeton_entrant_hash: String,
    #[serde(default = "default_ton_reponse")]
    pub ton_reponse: String,
}

fn default_true() -> bool {
    true
}
fn default_retention() -> u32 {
    90
}
fn default_taille_mo() -> u32 {
    5
}
fn default_max_pieces() -> u32 {
    4
}
fn default_ton_reponse() -> String {
    "vouvoiement".to_string()
}

pub(crate) fn normaliser_ton_reponse(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "vouvoiement" => Some("vouvoiement"),
        "tutoiement" => Some("tutoiement"),
        "neutre" => Some("neutre"),
        _ => None,
    }
}

impl Default for ReglagesIncidents {
    fn default() -> Self {
        Self {
            collecte_contexte_auto: true,
            capture_ecran_active: true,
            retention_pieces_jours: 90,
            taille_max_piece_mo: 5,
            max_pieces_par_ticket: 4,
            mots_cles_masques_sup: Vec::new(),
            webhook_alerte: String::new(),
            pont_kairn_actif: false,
            pont_kairn_url: String::new(),
            pont_kairn_projet_id: String::new(),
            pont_kairn_jeton: String::new(),
            pont_kairn_jeton_entrant_hash: String::new(),
            ton_reponse: default_ton_reponse(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReglagesIncidentsPublics {
    pub collecte_contexte_auto: bool,
    pub capture_ecran_active: bool,
    pub retention_pieces_jours: u32,
    pub taille_max_piece_mo: u32,
    pub max_pieces_par_ticket: u32,
    pub mots_cles_masques_sup: Vec<String>,
    pub webhook_alerte: String,
    pub pont_kairn_actif: bool,
    pub pont_kairn_url: String,
    pub pont_kairn_projet_id: String,
    pub pont_kairn_jeton_configure: bool,
    pub pont_kairn_jeton_entrant_configure: bool,
    pub ton_reponse: String,
}

pub(crate) fn vers_reglages_publics(r: &ReglagesIncidents) -> ReglagesIncidentsPublics {
    ReglagesIncidentsPublics {
        collecte_contexte_auto: r.collecte_contexte_auto,
        capture_ecran_active: r.capture_ecran_active,
        retention_pieces_jours: r.retention_pieces_jours,
        taille_max_piece_mo: r.taille_max_piece_mo,
        max_pieces_par_ticket: r.max_pieces_par_ticket,
        mots_cles_masques_sup: r.mots_cles_masques_sup.clone(),
        webhook_alerte: r.webhook_alerte.clone(),
        pont_kairn_actif: r.pont_kairn_actif,
        pont_kairn_url: r.pont_kairn_url.clone(),
        pont_kairn_projet_id: r.pont_kairn_projet_id.clone(),
        pont_kairn_jeton_configure: !r.pont_kairn_jeton.is_empty(),
        pont_kairn_jeton_entrant_configure: is_sha256_hex(&r.pont_kairn_jeton_entrant_hash),
        ton_reponse: normaliser_ton_reponse(&r.ton_reponse)
            .unwrap_or("vouvoiement")
            .to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct IncidentsStoreFile {
    #[serde(default)]
    compteur: u64,
    #[serde(default)]
    reglages: ReglagesIncidents,
    #[serde(default)]
    incidents: Vec<IncidentRecord>,
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Creation dossier incidents impossible: {e}"))?;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    Ok(())
}

fn load_store_unlocked(base_dir: &Path) -> IncidentsStoreFile {
    let path = base_dir.join("state.json");
    let Ok(raw) = fs::read_to_string(&path) else {
        return IncidentsStoreFile::default();
    };
    let mut parsed: IncidentsStoreFile = serde_json::from_str(&raw).unwrap_or_default();
    // Lecture non stricte : une URL ancienne ou abimee est ignoree sans bloquer le service.
    if !parsed.reglages.pont_kairn_url.is_empty()
        && valider_url_https_publique(&parsed.reglages.pont_kairn_url, "du pont Kairn").is_err()
    {
        parsed.reglages.pont_kairn_url.clear();
    }
    if !parsed.reglages.webhook_alerte.is_empty()
        && valider_url_https_publique(&parsed.reglages.webhook_alerte, "du webhook").is_err()
    {
        parsed.reglages.webhook_alerte.clear();
    }
    if !is_sha256_hex(&parsed.reglages.pont_kairn_jeton_entrant_hash) {
        parsed.reglages.pont_kairn_jeton_entrant_hash.clear();
    }
    parsed
}

fn save_store_unlocked(base_dir: &Path, store: &IncidentsStoreFile) -> Result<(), String> {
    ensure_private_dir(base_dir)?;
    let path = base_dir.join("state.json");
    let tmp = base_dir.join(format!("state.json.tmp.{}", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|e| format!("Serialisation incidents impossible: {e}"))?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("Ouverture fichier temporaire impossible: {e}"))?;
    file.write_all(&bytes)
        .map_err(|e| format!("Ecriture fichier temporaire impossible: {e}"))?;
    let _ = file.sync_all();
    drop(file);
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Remplacement atomique state.json impossible: {e}")
    })?;
    Ok(())
}

fn piece_file_path(base_dir: &Path, incident_id: &str, piece_id: &str) -> PathBuf {
    base_dir
        .join("pieces")
        .join(incident_id)
        .join(format!("{piece_id}.bin"))
}

fn decode_image_payload(raw_b64: &str) -> Result<Vec<u8>, String> {
    let stripped = raw_b64
        .trim()
        .split_once(";base64,")
        .map(|(_, data)| data)
        .unwrap_or(raw_b64.trim());
    base64::engine::general_purpose::STANDARD
        .decode(stripped)
        .map_err(|_| "Image Base64 invalide.".to_string())
}

fn store_image_piece(
    base_dir: &Path,
    incident_id: &str,
    nom_brut: &str,
    raw_b64: &str,
    max_mo: u32,
) -> Result<PieceJointeIncident, String> {
    let bytes = decode_image_payload(raw_b64)?;
    let max_bytes = (max_mo as usize).clamp(1, 25) * 1024 * 1024;
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(format!(
            "Piece jointe vide ou trop lourde (max {max_mo} Mo)."
        ));
    }
    let Some(mime) = detecter_mime_octets_magiques(&bytes) else {
        return Err("Format d'image non supporte (PNG, JPEG ou WebP uniquement).".to_string());
    };
    let piece_id = Uuid::new_v4().to_string();
    let dir = base_dir.join("pieces").join(incident_id);
    ensure_private_dir(&dir)?;
    let path = piece_file_path(base_dir, incident_id, &piece_id);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("Ecriture piece jointe impossible: {e}"))?;
    file.write_all(&bytes)
        .map_err(|e| format!("Ecriture octets piece jointe impossible: {e}"))?;
    let ext = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        _ => "bin",
    };
    let clean_name: String = nom_brut
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(100)
        .collect();
    let nom = if clean_name.is_empty() {
        format!("capture.{ext}")
    } else {
        clean_name
    };
    Ok(PieceJointeIncident {
        id: piece_id,
        nom,
        type_mime: mime.to_string(),
        taille_octets: bytes.len(),
        cree_le: now_iso_utc(),
        purgee_le: None,
    })
}

fn assainir_contexte(
    ctx: Option<ContexteTechniqueIncident>,
    mots_sup: &[String],
) -> Option<ContexteTechniqueIncident> {
    let ctx = ctx?;
    Some(ContexteTechniqueIncident {
        url: nettoyer_url_contexte(ctx.url.as_deref(), mots_sup),
        ecran: ctx
            .ecran
            .map(|e| tronquer_texte_incident(&masquer_texte_secrets(&e, mots_sup), 120)),
        navigateur: ctx.navigateur.map(|n| tronquer_texte_incident(&n, 200)),
        resolution: ctx.resolution.map(|r| truncate_chars(&r, 32)),
        console: ctx.console.map(|list| {
            let start = list.len().saturating_sub(60);
            list[start..]
                .iter()
                .map(|e| ConsoleLogEntry {
                    niveau: truncate_chars(&e.niveau, 16),
                    message: tronquer_texte_incident(
                        &masquer_texte_secrets(&e.message, mots_sup),
                        600,
                    ),
                    t: e.t,
                })
                .collect()
        }),
        erreurs: ctx.erreurs.map(|list| {
            let start = list.len().saturating_sub(30);
            list[start..]
                .iter()
                .map(|e| ErreurEntry {
                    message: tronquer_texte_incident(
                        &masquer_texte_secrets(&e.message, mots_sup),
                        400,
                    ),
                    source: nettoyer_url_contexte(e.source.as_deref(), mots_sup),
                    t: e.t,
                })
                .collect()
        }),
        reseau: ctx.reseau.map(|list| {
            let start = list.len().saturating_sub(40);
            list[start..]
                .iter()
                .map(|r| ReseauEntry {
                    methode: truncate_chars(&r.methode, 12).to_ascii_uppercase(),
                    chemin: nettoyer_url_contexte(Some(&r.chemin), mots_sup)
                        .unwrap_or_else(|| "/".to_string()),
                    statut: r.statut,
                    ms: r.ms.max(0),
                    t: r.t,
                })
                .collect()
        }),
        fil_actions: ctx.fil_actions.map(|list| {
            let start = list.len().saturating_sub(40);
            list[start..]
                .iter()
                .map(|a| FilActionEntry {
                    kind: truncate_chars(&a.kind, 32),
                    libelle: tronquer_texte_incident(
                        &masquer_texte_secrets(&a.libelle, mots_sup),
                        140,
                    ),
                    t: a.t,
                })
                .collect()
        }),
    })
}

fn incident_to_summary_json(inc: &IncidentRecord) -> Value {
    json!({
        "id": inc.id,
        "numero": inc.numero,
        "version": inc.version,
        "titre": inc.titre,
        "description": inc.description,
        "categorie": inc.categorie,
        "priorite": inc.priorite,
        "statut": inc.statut,
        "auteurNom": inc.auteur_nom,
        "creeLe": inc.cree_le,
        "misAJourLe": inc.mis_a_jour_le,
        "nbReponses": inc.reponses.len(),
        "pieces": inc.pieces,
        "reponses": inc.reponses,
        "liaisonRoadmap": inc.liaison_roadmap,
        "brouillonReponse": inc.brouillon_reponse,
    })
}

#[derive(Debug)]
pub(crate) struct CodeAppairageKairn {
    pub url: String,
    pub projet_id: String,
    pub secret: String,
}

pub(crate) fn decoder_code_appairage_kairn(brut: &str) -> Result<CodeAppairageKairn, String> {
    let invalide =
        || "Code d'appairage Kairn illisible : recopiez-le en entier depuis Kairn.".to_string();
    let code = brut.trim();
    let Some(encoded) = code.strip_prefix(PREFIXE_CODE_APPAIRAGE) else {
        return Err(invalide());
    };
    if code.len() > 4096 || encoded.is_empty() {
        return Err(invalide());
    }
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(encoded))
        .map_err(|_| invalide())?;
    let data: Value = serde_json::from_slice(&decoded).map_err(|_| invalide())?;
    let u = data.get("u").and_then(Value::as_str).ok_or_else(invalide)?;
    let projet_id = data
        .get("p")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let secret = data
        .get("c")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let secret_ok = secret.starts_with("kp_")
        && (19..=203).contains(&secret.len())
        && secret[3..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if projet_id.is_empty() || projet_id.len() > 120 || !secret_ok {
        return Err(invalide());
    }
    let url = valider_url_https_publique(u, "du serveur Kairn").map_err(|_| invalide())?;
    if url.is_empty() {
        return Err(invalide());
    }
    Ok(CodeAppairageKairn {
        url,
        projet_id: projet_id.to_string(),
        secret: secret.to_string(),
    })
}

fn assainir_liaison_roadmap(
    brut: Option<&Value>,
    projet_id_defaut: &str,
) -> Option<LiaisonRoadmap> {
    let obj = brut?.as_object()?;
    if let Some(f) = obj.get("fournisseur").and_then(Value::as_str)
        && f != "kairn"
    {
        return None;
    }
    let projet_id = obj
        .get("projetId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_chars(s, 120))
        .unwrap_or_else(|| projet_id_defaut.to_string());
    if projet_id.is_empty() {
        return None;
    }
    Some(LiaisonRoadmap {
        fournisseur: "kairn".to_string(),
        projet_id,
        lot_id: obj
            .get("lotId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 80)),
        lot_statut: obj
            .get("lotStatut")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 40)),
        lot_url: lien_affichable_ou_vide(obj.get("lotUrl").and_then(Value::as_str), 500),
        synchronise_le: obj
            .get("synchroniseLe")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 40)),
    })
}

fn construire_charge_pont_kairn(
    inc: &IncidentRecord,
    base_url: &str,
    mots_sup: &[String],
    ton_reponse: &str,
) -> Value {
    let route_raw = inc
        .contexte
        .as_ref()
        .and_then(|c| {
            c.ecran
                .clone()
                .or_else(|| nettoyer_url_contexte(c.url.as_deref(), mots_sup))
        })
        .unwrap_or_default();
    let pieces: Vec<Value> = inc
        .pieces
        .iter()
        .map(|p| {
            json!({
                "id": p.id,
                "nom": p.nom,
                "typeMime": p.type_mime,
                "tailleOctets": p.taille_octets,
            })
        })
        .collect();
    json!({
        "requestId": format!("inc-{}-v{}", inc.id, inc.version.max(1)),
        "sourceApp": APP_NAME_INCIDENT_KIT,
        "ticket": {
            "id": inc.id,
            "numero": inc.numero,
            "titre": truncate_chars(&masquer_texte_secrets(&inc.titre, mots_sup), 300),
            "description": truncate_chars(&masquer_texte_secrets(&inc.description, mots_sup), 2000),
            "categorie": inc.categorie,
            "priorite": inc.priorite,
            "statut": inc.statut,
            "route": masquer_texte_secrets(&route_raw, mots_sup),
            "urlSource": format!(
                "{}/?view=settings&tab=incidents&ticket={}",
                base_url.trim_end_matches('/'),
                url_encode_component(&inc.id)
            ),
            "auteurNom": truncate_chars(&inc.auteur_nom, 120),
            "pieces": pieces,
            "tonReponse": normaliser_ton_reponse(ton_reponse).unwrap_or("vouvoiement"),
            "creeLe": inc.cree_le,
            "misAJourLe": inc.mis_a_jour_le,
        }
    })
}

fn spawn_kairn_ingest_sync(base_dir: PathBuf, incident_id: String, base_url: String) {
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || {
            let (inc, reglages) = {
                let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
                let store = load_store_unlocked(&base_dir);
                if !store.reglages.pont_kairn_actif {
                    return;
                }
                let Some(found) = store
                    .incidents
                    .iter()
                    .find(|i| i.id == incident_id)
                    .cloned()
                else {
                    return;
                };
                (found, store.reglages)
            };
            let Ok(url) = valider_url_https_publique(&reglages.pont_kairn_url, "du pont Kairn")
            else {
                log::warn!("pont Kairn incident {incident_id}: URL invalide");
                return;
            };
            let projet_id = reglages.pont_kairn_projet_id.trim();
            let jeton = reglages.pont_kairn_jeton.trim();
            if url.is_empty() || projet_id.is_empty() || jeton.is_empty() {
                log::warn!("pont Kairn incident {incident_id}: reglages incomplets");
                return;
            }
            let endpoint = format!(
                "{}/api/tickets/{}/ingest",
                url.trim_end_matches('/'),
                url_encode_component(projet_id)
            );
            let charge = construire_charge_pont_kairn(
                &inc,
                &base_url,
                &reglages.mots_cles_masques_sup,
                &reglages.ton_reponse,
            );
            let Ok(body) = serde_json::to_string(&charge) else {
                return;
            };
            let resp = match minreq::post(&endpoint)
                .with_header("Authorization", format!("Bearer {jeton}"))
                .with_header("Content-Type", "application/json")
                .with_max_redirects(0)
                .with_timeout(5)
                .with_body(body)
                .send()
            {
                Ok(r) => r,
                Err(err) => {
                    log::warn!("pont Kairn ingest {incident_id} echoue: {err}");
                    return;
                }
            };
            if !(200..300).contains(&resp.status_code) {
                log::warn!(
                    "pont Kairn ingest {incident_id} refuse: HTTP {}",
                    resp.status_code
                );
                return;
            }
            let Ok(parsed) = serde_json::from_slice::<Value>(resp.as_bytes()) else {
                return;
            };
            if parsed.get("ok") == Some(&Value::Bool(false)) {
                log::warn!("pont Kairn ingest {incident_id}: ok=false");
                return;
            }
            let Some(liaison) = assainir_liaison_roadmap(parsed.get("liaisonRoadmap"), projet_id)
            else {
                return;
            };
            let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
            let mut store = load_store_unlocked(&base_dir);
            if let Some(target) = store.incidents.iter_mut().find(|i| i.id == incident_id) {
                let merged = match target.liaison_roadmap.take() {
                    Some(prev) => LiaisonRoadmap {
                        fournisseur: "kairn".to_string(),
                        projet_id: liaison.projet_id,
                        lot_id: liaison.lot_id.or(prev.lot_id),
                        lot_statut: liaison.lot_statut.or(prev.lot_statut),
                        lot_url: liaison.lot_url.or(prev.lot_url),
                        synchronise_le: liaison
                            .synchronise_le
                            .or(prev.synchronise_le)
                            .or_else(|| Some(now_iso_utc())),
                    },
                    None => LiaisonRoadmap {
                        synchronise_le: liaison.synchronise_le.or_else(|| Some(now_iso_utc())),
                        ..liaison
                    },
                };
                target.liaison_roadmap = Some(merged);
                let _ = save_store_unlocked(&base_dir, &store);
            }
        })
        .await;
    });
}

fn check_kairn_incoming_bearer(state: &ConsoleState, headers: &HeaderMap) -> Result<(), Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let base_dir = state.incidents_store_dir();
    let ok = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let store = load_store_unlocked(&base_dir);
        verifier_jeton_entrant_kairn(auth, &store.reglages)
    };
    if !ok {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Jeton Bearer Kairn absent ou invalide.",
            "Non autorise",
        ));
    }
    Ok(())
}

// ============================================================================
// Routes HTTP Axum
// ============================================================================

#[derive(Debug, Deserialize, Default)]
pub(crate) struct IncidentsListQuery {
    pub source: Option<String>,
}

/// `GET /api/incidents`:
/// - Avec `?source=support` : renvoie les tickets utilisateurs `@guthubrx/incident-kit@1.5.0`.
/// - Sans `?source=support` : conserve la reponse sentinelle Bridget existante et ajoute `tickets`.
pub(crate) async fn route_api_incidents_get_merged(
    State(state): State<ConsoleState>,
    Query(query): Query<IncidentsListQuery>,
    headers: HeaderMap,
) -> Response {
    if query.source.as_deref() == Some("support") {
        if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
            return error_response(status, code, msg, &format!("Refuse : {msg}"));
        }
        let base_dir = state.incidents_store_dir();
        let tickets: Vec<Value> = {
            let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
            let store = load_store_unlocked(&base_dir);
            store
                .incidents
                .iter()
                .rev()
                .map(incident_to_summary_json)
                .collect()
        };
        return json_with_headers(
            StatusCode::OK,
            json!({
                "ok": true,
                "incidents": tickets,
                "tickets": tickets,
            }),
        );
    }
    crate::console_admin::route_api_incidents_get(State(state), headers).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PieceEntreePayload {
    pub nom: Option<String>,
    pub contenu_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateIncidentPayload {
    pub titre: String,
    pub description: String,
    pub categorie: Option<String>,
    pub priorite: Option<String>,
    pub auteur_nom: Option<String>,
    pub contexte: Option<ContexteTechniqueIncident>,
    pub capture_png_data_url: Option<String>,
    pub pieces: Option<Vec<PieceEntreePayload>>,
}

pub(crate) async fn route_api_incidents_post(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(body): Json<CreateIncidentPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    let categorie = match body.categorie.as_deref().unwrap_or("bug") {
        "bug" | "amelioration" | "question" | "securite" => {
            body.categorie.as_deref().unwrap_or("bug").to_string()
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_category",
                "Categorie invalide.",
                "Categorie invalide",
            );
        }
    };
    let priorite = match body.priorite.as_deref().unwrap_or("normale") {
        "basse" | "normale" | "haute" | "critique" => {
            body.priorite.as_deref().unwrap_or("normale").to_string()
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_priority",
                "Priorite invalide.",
                "Priorite invalide",
            );
        }
    };

    let base_dir = state.incidents_store_dir();
    let created = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let mots = store.reglages.mots_cles_masques_sup.clone();
        let titre = truncate_chars(&masquer_texte_secrets(body.titre.trim(), &mots), 200);
        let description =
            truncate_chars(&masquer_texte_secrets(body.description.trim(), &mots), 8000);
        if titre.is_empty() || description.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "missing_fields",
                "Le titre et la description sont obligatoires.",
                "Champs requis",
            );
        }
        let id = Uuid::new_v4().to_string();
        let max_pieces = store.reglages.max_pieces_par_ticket.clamp(1, 10) as usize;
        let max_mo = store.reglages.taille_max_piece_mo.clamp(1, 25);
        let mut pieces = Vec::new();
        if store.reglages.capture_ecran_active
            && let Some(data_url) = body.capture_png_data_url.as_deref()
            && !data_url.trim().is_empty()
        {
            match store_image_piece(&base_dir, &id, "capture.png", data_url, max_mo) {
                Ok(p) => pieces.push(p),
                Err(err) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_attachment",
                        &err,
                        "Piece jointe refusee",
                    );
                }
            }
        }
        if let Some(extra) = body.pieces {
            for item in extra {
                if pieces.len() >= max_pieces {
                    break;
                }
                let Some(b64) = item.contenu_base64.as_deref() else {
                    continue;
                };
                if b64.trim().is_empty() {
                    continue;
                }
                match store_image_piece(
                    &base_dir,
                    &id,
                    item.nom.as_deref().unwrap_or("piece.png"),
                    b64,
                    max_mo,
                ) {
                    Ok(p) => pieces.push(p),
                    Err(err) => {
                        return error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_attachment",
                            &err,
                            "Piece jointe refusee",
                        );
                    }
                }
            }
        }
        store.compteur = store.compteur.saturating_add(1);
        let numero = format!("INC-{:04}", store.compteur);
        let now = now_iso_utc();
        let contexte = if store.reglages.collecte_contexte_auto {
            assainir_contexte(body.contexte, &mots)
        } else {
            None
        };
        let inc = IncidentRecord {
            id: id.clone(),
            numero,
            version: 1,
            titre,
            description,
            categorie,
            priorite,
            statut: "nouveau".to_string(),
            auteur_id: "console-admin".to_string(),
            auteur_nom: truncate_chars(
                body.auteur_nom
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Administrateur Bridget"),
                120,
            ),
            contexte,
            pieces,
            reponses: Vec::new(),
            cree_le: now.clone(),
            mis_a_jour_le: now,
            clos_le: None,
            liaison_roadmap: None,
            brouillon_reponse: None,
            cles_brouillons_vues: Vec::new(),
        };
        store.incidents.push(inc.clone());
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        inc
    };

    let base_url = state.public_base_url(&headers);
    spawn_kairn_ingest_sync(base_dir, created.id.clone(), base_url);

    json_with_headers(
        StatusCode::CREATED,
        json!({
            "ok": true,
            "incident": incident_to_summary_json(&created),
        }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateStatutPayload {
    pub statut: String,
}

pub(crate) async fn route_api_incidents_statut_patch(
    State(state): State<ConsoleState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<UpdateStatutPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    if !valid_id_segment(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket invalide.",
            "ID invalide",
        );
    }
    if !matches!(
        body.statut.as_str(),
        "nouveau" | "en_cours" | "resolu" | "ferme"
    ) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_status",
            "Statut invalide.",
            "Statut invalide",
        );
    }
    let base_dir = state.incidents_store_dir();
    let updated = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let Some(inc) = store.incidents.iter_mut().find(|i| i.id == id) else {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                "Ticket introuvable.",
                "Introuvable",
            );
        };
        inc.statut = body.statut.clone();
        inc.version = inc.version.saturating_add(1);
        inc.mis_a_jour_le = now_iso_utc();
        inc.clos_le = if matches!(inc.statut.as_str(), "resolu" | "ferme") {
            Some(inc.mis_a_jour_le.clone())
        } else {
            None
        };
        let cloned = inc.clone();
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        cloned
    };

    spawn_kairn_ingest_sync(
        base_dir,
        updated.id.clone(),
        state.public_base_url(&headers),
    );
    json_with_headers(
        StatusCode::OK,
        json!({ "ok": true, "incident": incident_to_summary_json(&updated) }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateReponsePayload {
    pub message: String,
    pub auteur_nom: Option<String>,
    pub est_equipe: Option<bool>,
    pub pieces: Option<Vec<PieceEntreePayload>>,
}

pub(crate) async fn route_api_incidents_reponses_post(
    State(state): State<ConsoleState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<CreateReponsePayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    if !valid_id_segment(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket invalide.",
            "ID invalide",
        );
    }
    let base_dir = state.incidents_store_dir();
    let updated = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let mots = store.reglages.mots_cles_masques_sup.clone();
        let max_pieces = store.reglages.max_pieces_par_ticket.clamp(1, 10) as usize;
        let max_mo = store.reglages.taille_max_piece_mo.clamp(1, 25);
        let msg = truncate_chars(&masquer_texte_secrets(body.message.trim(), &mots), 4000);
        if msg.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "empty_message",
                "Le message de reponse est vide.",
                "Message vide",
            );
        }
        let Some(inc) = store.incidents.iter_mut().find(|i| i.id == id) else {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                "Ticket introuvable.",
                "Introuvable",
            );
        };
        if let Some(extra) = body.pieces {
            for item in extra {
                if inc.pieces.len() >= max_pieces {
                    break;
                }
                let Some(b64) = item.contenu_base64.as_deref() else {
                    continue;
                };
                if b64.trim().is_empty() {
                    continue;
                }
                match store_image_piece(
                    &base_dir,
                    &id,
                    item.nom.as_deref().unwrap_or("piece.png"),
                    b64,
                    max_mo,
                ) {
                    Ok(p) => inc.pieces.push(p),
                    Err(err) => {
                        return error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_attachment",
                            &err,
                            "Piece jointe refusee",
                        );
                    }
                }
            }
        }
        let now = now_iso_utc();
        inc.reponses.push(ReponseIncident {
            id: Uuid::new_v4().to_string(),
            auteur_id: "console-admin".to_string(),
            auteur_nom: truncate_chars(
                body.auteur_nom
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Equipe Bridget"),
                120,
            ),
            est_equipe: body.est_equipe.unwrap_or(true),
            message: msg,
            cree_le: now.clone(),
        });
        inc.version = inc.version.saturating_add(1);
        inc.mis_a_jour_le = now;
        let cloned = inc.clone();
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        cloned
    };

    spawn_kairn_ingest_sync(
        base_dir,
        updated.id.clone(),
        state.public_base_url(&headers),
    );
    json_with_headers(
        StatusCode::CREATED,
        json!({ "ok": true, "incident": incident_to_summary_json(&updated) }),
    )
}

pub(crate) async fn route_api_incidents_reglages_get(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, false) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    let base_dir = state.incidents_store_dir();
    let publics = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let store = load_store_unlocked(&base_dir);
        vers_reglages_publics(&store.reglages)
    };
    json_with_headers(StatusCode::OK, json!({ "ok": true, "reglages": publics }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateReglagesPayload {
    pub collecte_contexte_auto: Option<bool>,
    pub capture_ecran_active: Option<bool>,
    pub retention_pieces_jours: Option<i64>,
    pub taille_max_piece_mo: Option<i64>,
    pub max_pieces_par_ticket: Option<i64>,
    pub mots_cles_masques_sup: Option<Vec<String>>,
    pub webhook_alerte: Option<String>,
    pub pont_kairn_actif: Option<bool>,
    pub pont_kairn_url: Option<String>,
    pub pont_kairn_projet_id: Option<String>,
    /// Absent ou vide = conserver l'actuel ; `null` explicite = effacer.
    #[serde(default, deserialize_with = "deserialize_double_option_string")]
    pub pont_kairn_jeton: Option<Option<String>>,
    pub ton_reponse: Option<String>,
}

fn deserialize_double_option_string<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

pub(crate) async fn route_api_incidents_reglages_put(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(body): Json<UpdateReglagesPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    let base_dir = state.incidents_store_dir();
    let publics = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let r = &mut store.reglages;
        if let Some(v) = body.collecte_contexte_auto {
            r.collecte_contexte_auto = v;
        }
        if let Some(v) = body.capture_ecran_active {
            r.capture_ecran_active = v;
        }
        if let Some(v) = body.retention_pieces_jours {
            r.retention_pieces_jours = v.clamp(7, 3650) as u32;
        }
        if let Some(v) = body.taille_max_piece_mo {
            r.taille_max_piece_mo = v.clamp(1, 25) as u32;
        }
        if let Some(v) = body.max_pieces_par_ticket {
            r.max_pieces_par_ticket = v.clamp(1, 10) as u32;
        }
        if let Some(list) = body.mots_cles_masques_sup {
            let mut seen = HashSet::new();
            r.mots_cles_masques_sup = list
                .into_iter()
                .map(|m| m.trim().to_ascii_lowercase())
                .filter(|m| m.len() >= 2 && seen.insert(m.clone()))
                .take(100)
                .collect();
        }
        if let Some(raw_wh) = body.webhook_alerte {
            match valider_url_https_publique(&raw_wh, "du webhook d alerte") {
                Ok(clean) => r.webhook_alerte = clean,
                Err(err) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_webhook",
                        &err,
                        "URL webhook invalide",
                    );
                }
            }
        }
        if let Some(v) = body.pont_kairn_actif {
            r.pont_kairn_actif = v;
        }
        if let Some(raw_url) = body.pont_kairn_url {
            match valider_url_https_publique(&raw_url, "du pont Kairn") {
                Ok(clean) => r.pont_kairn_url = clean,
                Err(err) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_pont_url",
                        &err,
                        "URL pont Kairn invalide",
                    );
                }
            }
        }
        if let Some(proj) = body.pont_kairn_projet_id {
            r.pont_kairn_projet_id = truncate_chars(proj.trim(), 120);
        }
        if let Some(raw_ton) = body.ton_reponse {
            match normaliser_ton_reponse(&raw_ton) {
                Some(valid) => r.ton_reponse = valid.to_string(),
                None => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_ton_reponse",
                        "tonReponse invalide (attendu : vouvoiement, tutoiement ou neutre).",
                        "Ton de reponse invalide",
                    );
                }
            }
        }
        if let Some(opt_tok) = body.pont_kairn_jeton {
            match opt_tok {
                None => r.pont_kairn_jeton.clear(),
                Some(tok) => {
                    let t = tok.trim();
                    if !t.is_empty() {
                        if !t.bytes().all(|b| (0x21..=0x7e).contains(&b)) || t.len() > 500 {
                            return error_response(
                                StatusCode::BAD_REQUEST,
                                "invalid_token",
                                "Format du jeton pont Kairn invalide.",
                                "Jeton invalide",
                            );
                        }
                        r.pont_kairn_jeton = t.to_string();
                    }
                }
            }
        }
        // pont_kairn_jeton_entrant_hash n'est JAMAIS modifiable via PUT /reglages.
        let publics = vers_reglages_publics(r);
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        publics
    };
    json_with_headers(StatusCode::OK, json!({ "ok": true, "reglages": publics }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppairerKairnPayload {
    pub code: String,
}

pub(crate) async fn route_api_incidents_pont_kairn_appairer(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
    Json(body): Json<AppairerKairnPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    let decoded = match decoder_code_appairage_kairn(&body.code) {
        Ok(d) => d,
        Err(err) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_pairing_code",
                &err,
                "Code invalide",
            );
        }
    };
    let jeton_service = match generer_jeton_service() {
        Ok(t) => t,
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "rng_error",
                &err,
                "Erreur interne",
            );
        }
    };
    let jeton_entrant_hash = hacher_jeton_entrant(&jeton_service);
    let source_base_url = state.public_base_url(&headers);
    let endpoint = format!(
        "{}/api/tickets/{}/bridge/pair-exchange",
        decoded.url.trim_end_matches('/'),
        url_encode_component(&decoded.projet_id)
    );
    let exchange_body = json!({
        "code": decoded.secret,
        "sourceApp": APP_NAME_INCIDENT_KIT,
        "sourceBaseUrl": source_base_url.trim_end_matches('/'),
        "serviceToken": jeton_service,
        "mediaPathTemplate": "/api/incidents/{ticketId}/pieces/{pieceId}/relais",
        "draftPathTemplate": "/api/incidents/{ticketId}/brouillon",
    });

    let exchange_res = tokio::task::spawn_blocking(move || -> Result<(String, Option<String>, Option<i64>), (StatusCode, String)> {
        let payload_str = serde_json::to_string(&exchange_body)
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Erreur interne de serialisation.".to_string()))?;
        let resp = minreq::post(&endpoint)
            .with_header("Content-Type", "application/json")
            .with_max_redirects(0)
            .with_timeout(8)
            .with_body(payload_str)
            .send()
            .map_err(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    "Kairn est injoignable : verifiez son adresse et reessayez.".to_string(),
                )
            })?;
        if matches!(resp.status_code, 400 | 401 | 403 | 404 | 409 | 410) {
            return Err((
                StatusCode::BAD_REQUEST,
                "Code d'appairage refuse par Kairn : il est expire, deja utilise ou invalide. Creez-en un nouveau.".to_string(),
            ));
        }
        if !(200..300).contains(&resp.status_code) {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("Kairn a refuse l'appairage (HTTP {}).", resp.status_code),
            ));
        }
        let parsed: Value = serde_json::from_slice(resp.as_bytes()).unwrap_or(Value::Null);
        let ingest_token = parsed
            .get("ingestToken")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let token_valid = (8..=500).contains(&ingest_token.len())
            && ingest_token.bytes().all(|b| (0x21..=0x7e).contains(&b));
        if parsed.get("ok") == Some(&Value::Bool(false)) || !token_valid {
            return Err((
                StatusCode::BAD_GATEWAY,
                "Reponse d'appairage de Kairn incomplete : aucun jeton recu.".to_string(),
            ));
        }
        let ton = parsed
            .get("tonReponse")
            .and_then(Value::as_str)
            .map(|s| truncate_chars(s, 40));
        let synthese = parsed.get("syntheseIntervalJours").and_then(Value::as_i64);
        Ok((ingest_token.to_string(), ton, synthese))
    })
    .await;

    let (jeton_sortant, ton_reponse, synthese_interval) = match exchange_res {
        Ok(Ok(tuple)) => tuple,
        Ok(Err((status, msg))) => {
            return error_response(status, "pairing_failed", &msg, "Appairage refuse");
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "pairing_task_error",
                "Echec interne durant l'appairage Kairn.",
                "Erreur interne",
            );
        }
    };

    let base_dir = state.incidents_store_dir();
    let publics = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        store.reglages.pont_kairn_actif = true;
        store.reglages.pont_kairn_url = decoded.url;
        store.reglages.pont_kairn_projet_id = decoded.projet_id;
        store.reglages.pont_kairn_jeton = jeton_sortant;
        store.reglages.pont_kairn_jeton_entrant_hash = jeton_entrant_hash;
        if let Some(valid_ton) = ton_reponse.as_deref().and_then(normaliser_ton_reponse)
            && store.reglages.ton_reponse.trim().is_empty()
        {
            store.reglages.ton_reponse = valid_ton.to_string();
        }
        let publics = vers_reglages_publics(&store.reglages);
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        publics
    };

    let mut out = json!({
        "ok": true,
        "reglages": publics,
    });
    if let Some(ton) = ton_reponse {
        out["tonReponse"] = json!(ton);
    }
    if let Some(jours) = synthese_interval {
        out["syntheseIntervalJours"] = json!(jours);
    }
    json_with_headers(StatusCode::OK, out)
}

pub(crate) async fn route_api_incidents_pont_kairn_deconnecter(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    let base_dir = state.incidents_store_dir();
    let publics = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        store.reglages.pont_kairn_actif = false;
        store.reglages.pont_kairn_jeton.clear();
        store.reglages.pont_kairn_jeton_entrant_hash.clear();
        let publics = vers_reglages_publics(&store.reglages);
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        publics
    };
    json_with_headers(StatusCode::OK, json!({ "ok": true, "reglages": publics }))
}

/// `GET /api/incidents/pont-kairn/ping` (route entrante appelee par Kairn avec Bearer).
pub(crate) async fn route_api_incidents_pont_kairn_ping(
    State(state): State<ConsoleState>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_kairn_incoming_bearer(&state, &headers) {
        return resp;
    }
    json_with_headers(
        StatusCode::OK,
        json!({
            "ok": true,
            "app": APP_NAME_INCIDENT_KIT,
            "version": VERSION_INCIDENT_KIT,
        }),
    )
}

/// `GET /api/incidents/{id}/pieces/{piece_id}/relais` (route entrante Kairn avec Bearer).
pub(crate) async fn route_api_incidents_piece_relais(
    State(state): State<ConsoleState>,
    AxumPath((id, piece_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_kairn_incoming_bearer(&state, &headers) {
        return resp;
    }
    if !valid_id_segment(&id) || !valid_id_segment(&piece_id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket ou piece invalide.",
            "ID invalide",
        );
    }
    let base_dir = state.incidents_store_dir();
    let piece_meta = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let store = load_store_unlocked(&base_dir);
        store
            .incidents
            .iter()
            .find(|i| i.id == id)
            .and_then(|i| {
                i.pieces
                    .iter()
                    .find(|p| p.id == piece_id && p.purgee_le.is_none())
            })
            .cloned()
    };
    let Some(piece) = piece_meta else {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            "Piece jointe introuvable ou purgee.",
            "Introuvable",
        );
    };
    let path = piece_file_path(&base_dir, &id, &piece_id);
    let Ok(bytes) = fs::read(&path) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            "Fichier de piece jointe absent.",
            "Introuvable",
        );
    };
    let Some(mime) = detecter_mime_octets_magiques(&bytes) else {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_media",
            "Contenu binaire image non reconnu.",
            "Media invalide",
        );
    };
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    let safe_name: String = piece
        .nom
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(80)
        .collect();
    if let Ok(val) = HeaderValue::from_str(&format!("inline; filename=\"{safe_name}\"")) {
        resp_headers.insert(header::CONTENT_DISPOSITION, val);
    }
    (StatusCode::OK, resp_headers, bytes).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DepotBrouillonPayload {
    pub cle_idempotence: Option<String>,
    pub source: String,
    pub message: String,
    pub lot_id: Option<String>,
    pub lot_titre: Option<String>,
    pub ecran_url: Option<String>,
    pub preuve_url: Option<String>,
}

/// `POST /api/incidents/{id}/brouillon` (route entrante Kairn avec Bearer, idempotente).
pub(crate) async fn route_api_incidents_brouillon_post(
    State(state): State<ConsoleState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<DepotBrouillonPayload>,
) -> Response {
    if let Err(resp) = check_kairn_incoming_bearer(&state, &headers) {
        return resp;
    }
    if !valid_id_segment(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket invalide.",
            "ID invalide",
        );
    }
    if !matches!(body.source.as_str(), "kairn_en_prod" | "manuel") {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_source",
            "Source de brouillon inconnue.",
            "Source invalide",
        );
    }
    let ecran_url = match body.ecran_url.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => match lien_affichable_ou_vide(Some(raw), 500) {
            Some(valid) => Some(valid),
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_url",
                    "Le lien de l'ecran doit etre une adresse http ou https complete.",
                    "URL invalide",
                );
            }
        },
    };
    let preuve_url = match body.preuve_url.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => match lien_affichable_ou_vide(Some(raw), 500) {
            Some(valid) => Some(valid),
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_url",
                    "Le lien de la preuve doit etre une adresse http ou https complete.",
                    "URL invalide",
                );
            }
        },
    };

    let base_dir = state.incidents_store_dir();
    let result_inc = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let mots = store.reglages.mots_cles_masques_sup.clone();
        let Some(inc) = store.incidents.iter_mut().find(|i| i.id == id) else {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                "Ticket introuvable.",
                "Introuvable",
            );
        };
        let cle = body
            .cle_idempotence
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 160));
        if let Some(ref k) = cle
            && inc.cles_brouillons_vues.iter().any(|seen| seen == k)
        {
            // Idempotence stricte : relance ignoree sans recreer ni ecraser.
            return json_with_headers(
                StatusCode::OK,
                json!({ "ok": true, "idempotent": true, "incident": incident_to_summary_json(inc) }),
            );
        }
        let message = truncate_chars(masquer_texte_secrets(&body.message, &mots).trim(), 4000);
        if message.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "empty_draft",
                "Le brouillon de reponse est vide.",
                "Brouillon vide",
            );
        }
        let now = now_iso_utc();
        inc.brouillon_reponse = Some(BrouillonReponseIncident {
            id: Uuid::new_v4().to_string(),
            cle_idempotence: cle.clone(),
            message,
            source: body.source.clone(),
            lot_id: body
                .lot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 80)),
            lot_titre: body
                .lot_titre
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| masquer_texte_secrets(&truncate_chars(s, 200), &mots)),
            ecran_url,
            preuve_url,
            statut: "brouillon".to_string(),
            genere_le: now.clone(),
        });
        if let Some(k) = cle {
            inc.cles_brouillons_vues.push(k);
            if inc.cles_brouillons_vues.len() > MAX_CLES_BROUILLONS_VUES {
                let excess = inc.cles_brouillons_vues.len() - MAX_CLES_BROUILLONS_VUES;
                inc.cles_brouillons_vues.drain(..excess);
            }
        }
        inc.mis_a_jour_le = now;
        let cloned = inc.clone();
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        cloned
    };

    json_with_headers(
        StatusCode::OK,
        json!({ "ok": true, "incident": incident_to_summary_json(&result_inc) }),
    )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ValiderBrouillonPayload {
    pub message: Option<String>,
    pub auteur_nom: Option<String>,
}

pub(crate) async fn route_api_incidents_brouillon_valider(
    State(state): State<ConsoleState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<ValiderBrouillonPayload>,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    if !valid_id_segment(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket invalide.",
            "ID invalide",
        );
    }
    let base_dir = state.incidents_store_dir();
    let updated = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let mots = store.reglages.mots_cles_masques_sup.clone();
        let Some(inc) = store.incidents.iter_mut().find(|i| i.id == id) else {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                "Ticket introuvable.",
                "Introuvable",
            );
        };
        let Some(brouillon) = inc.brouillon_reponse.as_mut() else {
            return error_response(
                StatusCode::CONFLICT,
                "no_draft",
                "Aucun brouillon a valider sur ce ticket.",
                "Aucun brouillon",
            );
        };
        if brouillon.statut != "brouillon" {
            return error_response(
                StatusCode::CONFLICT,
                "draft_already_settled",
                "Ce brouillon a deja ete valide ou rejete.",
                "Deja traite",
            );
        }
        let raw_msg = body
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&brouillon.message);
        let final_msg = truncate_chars(&masquer_texte_secrets(raw_msg, &mots), 4000);
        if final_msg.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "empty_message",
                "Le message publie ne peut pas etre vide.",
                "Message vide",
            );
        }
        let now = now_iso_utc();
        brouillon.message = final_msg.clone();
        brouillon.statut = "valide".to_string();
        inc.reponses.push(ReponseIncident {
            id: Uuid::new_v4().to_string(),
            auteur_id: "console-admin".to_string(),
            auteur_nom: truncate_chars(
                body.auteur_nom
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Equipe Bridget"),
                120,
            ),
            est_equipe: true,
            message: final_msg,
            cree_le: now.clone(),
        });
        inc.version = inc.version.saturating_add(1);
        inc.mis_a_jour_le = now;
        let cloned = inc.clone();
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        cloned
    };

    spawn_kairn_ingest_sync(
        base_dir,
        updated.id.clone(),
        state.public_base_url(&headers),
    );
    json_with_headers(
        StatusCode::OK,
        json!({ "ok": true, "incident": incident_to_summary_json(&updated) }),
    )
}

pub(crate) async fn route_api_incidents_brouillon_rejeter(
    State(state): State<ConsoleState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if let Err((status, code, msg)) = check_private_auth(&state, &headers, true) {
        return error_response(status, code, msg, &format!("Refuse : {msg}"));
    }
    if !valid_id_segment(&id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Identifiant de ticket invalide.",
            "ID invalide",
        );
    }
    let base_dir = state.incidents_store_dir();
    let updated = {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = load_store_unlocked(&base_dir);
        let Some(inc) = store.incidents.iter_mut().find(|i| i.id == id) else {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                "Ticket introuvable.",
                "Introuvable",
            );
        };
        let Some(brouillon) = inc.brouillon_reponse.as_mut() else {
            return error_response(
                StatusCode::CONFLICT,
                "no_draft",
                "Aucun brouillon a rejeter sur ce ticket.",
                "Aucun brouillon",
            );
        };
        brouillon.statut = "rejete".to_string();
        inc.mis_a_jour_le = now_iso_utc();
        let cloned = inc.clone();
        if let Err(err) = save_store_unlocked(&base_dir, &store) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "storage_error",
                &err,
                "Echec sauvegarde",
            );
        }
        cloned
    };
    json_with_headers(
        StatusCode::OK,
        json!({ "ok": true, "incident": incident_to_summary_json(&updated) }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incident_kit_130_secret_masking_and_ssrf_guard() {
        let masked = masquer_texte_secrets(
            "en-tete Bearer eyJhbGciOi.abc token=sk-12345 custom_key=secret99",
            &["custom_key".to_string()],
        );
        assert!(masked.contains("Bearer [masque]"), "{masked}");
        assert!(masked.contains("token=[masque]"), "{masked}");
        assert!(masked.contains("custom_key=[masque]"), "{masked}");
        assert!(!masked.contains("sk-12345"));
        assert!(!masked.contains("secret99"));

        assert!(valider_url_https_publique("https://kairn.cartae.app/", "test").is_ok());
        assert!(valider_url_https_publique("http://kairn.cartae.app", "test").is_err());
        assert!(valider_url_https_publique("https://127.0.0.1/api", "test").is_err());
        assert!(valider_url_https_publique("https://[::ffff:10.0.0.1]/api", "test").is_err());
        assert!(valider_url_https_publique("https://localhost/api", "test").is_err());
        assert!(valider_url_https_publique("https://user:pass@kairn.cartae.app", "test").is_err());
    }

    #[test]
    fn incident_kit_130_decode_pairing_code_and_verify_bearer_constant_time() {
        let raw_json = json!({
            "u": "https://kairn.cartae.app",
            "p": "proj-bridget",
            "c": "kp_0123456789abcdef0123456789"
        });
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&raw_json).unwrap());
        let code = format!("kairn_pair_v1.{encoded}");
        let parsed = decoder_code_appairage_kairn(&code).unwrap();
        assert_eq!(parsed.url, "https://kairn.cartae.app");
        assert_eq!(parsed.projet_id, "proj-bridget");

        let bad_err = decoder_code_appairage_kairn("kairn_pair_v1.SECRET_LEAK_TEST").unwrap_err();
        assert!(!bad_err.contains("SECRET_LEAK_TEST"));

        let tok = generer_jeton_service().unwrap();
        assert!(tok.starts_with("ik_srv_"));
        assert_eq!(tok.len(), 7 + 64);
        let reglages = ReglagesIncidents {
            pont_kairn_jeton_entrant_hash: hacher_jeton_entrant(&tok),
            ..Default::default()
        };
        assert!(verifier_jeton_entrant_kairn(
            Some(&format!("Bearer {tok}")),
            &reglages
        ));
        assert!(!verifier_jeton_entrant_kairn(
            Some("Bearer ik_srv_wrong"),
            &reglages
        ));
        let publics = vers_reglages_publics(&reglages);
        assert!(publics.pont_kairn_jeton_entrant_configure);
        assert!(!publics.pont_kairn_jeton_configure);
    }

    #[test]
    fn incident_kit_130_magic_bytes_detection() {
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
        assert_eq!(detecter_mime_octets_magiques(&png), Some("image/png"));
        let jpg = [0xff, 0xd8, 0xff, 0xe0];
        assert_eq!(detecter_mime_octets_magiques(&jpg), Some("image/jpeg"));
        let webp = b"RIFF\x24\x00\x00\x00WEBP";
        assert_eq!(detecter_mime_octets_magiques(webp), Some("image/webp"));
        assert_eq!(detecter_mime_octets_magiques(b"<svg></svg>"), None);
    }

    #[test]
    fn incident_kit_140_ton_reponse_validation_and_kairn_payload() {
        assert_eq!(normaliser_ton_reponse("vouvoiement"), Some("vouvoiement"));
        assert_eq!(normaliser_ton_reponse(" Tutoiement "), Some("tutoiement"));
        assert_eq!(normaliser_ton_reponse("NEUTRE"), Some("neutre"));
        assert_eq!(normaliser_ton_reponse("familier"), None);

        let inc = IncidentRecord {
            id: "inc-140".into(),
            numero: "INC-0042".into(),
            version: 1,
            titre: "Test ton reponse".into(),
            description: "Description".into(),
            categorie: "bug".into(),
            priorite: "normale".into(),
            statut: "nouveau".into(),
            auteur_id: "admin".into(),
            auteur_nom: "Francois".into(),
            contexte: None,
            pieces: Vec::new(),
            reponses: Vec::new(),
            cree_le: "2026-12-09T15:00:00Z".into(),
            mis_a_jour_le: "2026-12-09T15:00:00Z".into(),
            clos_le: None,
            liaison_roadmap: None,
            brouillon_reponse: None,
            cles_brouillons_vues: Vec::new(),
        };
        let charge =
            construire_charge_pont_kairn(&inc, "https://bridget.cartae.app", &[], "tutoiement");
        assert_eq!(charge["ticket"]["tonReponse"], json!("tutoiement"));
        let charge_def =
            construire_charge_pont_kairn(&inc, "https://bridget.cartae.app", &[], "invalide");
        assert_eq!(charge_def["ticket"]["tonReponse"], json!("vouvoiement"));
    }
}
