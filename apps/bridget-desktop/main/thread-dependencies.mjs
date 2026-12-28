// La simulation et le retrait consultent le même état, y compris les
// demandes dont l'issue reste inconnue après la fermeture du Bureau.
export function threadDependencies(s,id){
  return s.one(`SELECT
    EXISTS(SELECT 1 FROM jobs WHERE thread=$id AND phase NOT IN ('finished','cancelled','failed','refused')) AS active,
    EXISTS(SELECT 1 FROM waiting WHERE thread=$id) AS queued,
    EXISTS(SELECT 1 FROM messages WHERE thread=$id AND json_extract(meta,'$.origin')='t3'
      AND json_extract(meta,'$.status') IN ('queued','pending','running','starting','preparing','waiting')) AS following,
    (SELECT count(*) FROM profile_wake_grants WHERE thread=$id AND revoked=0
      AND ((used=0 AND due+600>unixepoch()) OR (used=1 AND confirmed=0))) AS localGrants`,{id})
}
