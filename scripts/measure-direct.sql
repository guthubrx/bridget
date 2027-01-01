-- sqlite3 -readonly, paramètres Unix en secondes : @debut inclus, @fin exclu.
-- Une ligne par état. Ne jamais assimiler un reçu à une lecture.
-- Seules les demandes suivies ont un temps de réponse attribuable.
WITH direct AS (
    SELECT d.phase, d.acked_at - i.issued_at AS remise_s,
           r.state AS suivi, r.completed_at - i.issued_at AS fin_s
      FROM send_deliveries d
      JOIN idempotency_records i USING(issuer_scope, operation_kind, idempotency_key)
      LEFT JOIN tracked_requests r ON r.id = d.idempotency_key
        AND r.sender = json_extract(CAST(d.message_bytes AS TEXT), '$.from')
        AND r.target = json_extract(CAST(d.message_bytes AS TEXT), '$.to')
     WHERE d.operation_kind = 'send' AND d.idempotency_key GLOB 'mcp-[0-9]*'
       AND i.issued_at >= @debut AND i.issued_at < @fin
       AND json_valid(CAST(d.message_bytes AS TEXT))
       AND json_extract(CAST(d.message_bytes AS TEXT), '$.desktop_thread') IS NULL
       AND json_extract(CAST(d.message_bytes AS TEXT), '$.delegated_origin') IS NULL
       AND json_extract(CAST(d.message_bytes AS TEXT), '$.origin') IS NULL
       AND coalesce(json_array_length(CAST(d.message_bytes AS TEXT), '$.references'), 0) = 0
       AND length(json_extract(CAST(d.message_bytes AS TEXT), '$.from')) = 36
), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY phase, suivi ORDER BY remise_s) AS rang,
           count(*) OVER (PARTITION BY phase, suivi) AS total
      FROM direct
)
SELECT phase, suivi, count(*) AS envois, count(remise_s) AS recus,
       count(*) FILTER (WHERE remise_s BETWEEN 0 AND 1) AS recus_sous_2s,
       max(remise_s) FILTER (WHERE rang = (total + 1) / 2) AS mediane_basse_s,
       max(remise_s) FILTER (WHERE rang = (95 * total + 99) / 100) AS p95_s,
       max(remise_s) AS max_s, count(fin_s) AS fins_suivies,
       round(avg(fin_s), 1) AS fin_moyenne_s
  FROM ranked GROUP BY phase, suivi ORDER BY phase, suivi;
