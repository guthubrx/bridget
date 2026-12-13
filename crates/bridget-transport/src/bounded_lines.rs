//! Lecteur de lignes UTF-8 borné en mémoire pour les flux stdout des transports fournisseurs.
//!
//! Remplace `BufRead::lines()` et `BufRead::read_line()` afin qu'une sortie fournisseur
//! malformée sans retour à la ligne ne puisse jamais provoquer un OOM dans le daemon ou le worker.

use std::io::{self, BufRead, BufReader, Read};

/// Taille maximale autorisée par ligne JSON-RPC / stream-json (16 Mio).
/// Suffisante pour des sorties d'outils volumineuses tout en empêchant une croissance mémoire infinie.
pub const MAX_TRANSPORT_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Lit une ligne terminée par `\n` (ou EOF) dans `reader`, en bornant strictement
/// le nombre d'octets accumulés à `max_bytes`.
///
/// Retourne `Ok(None)` sur EOF propre, `Ok(Some(ligne_sans_crlf))` si une ligne valide
/// est lue, ou `Err(ErrorKind::InvalidData)` si la ligne dépasse `max_bytes` ou n'est pas UTF-8.
pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let needed = pos + 1;
            if buf.len().saturating_add(pos) > max_bytes {
                reader.consume(needed);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("ligne de transport dépassant le plafond de {max_bytes} octets"),
                ));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(needed);
            break;
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("ligne de transport dépassant le plafond de {max_bytes} octets"),
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))
}

/// Itérateur de lignes bornées en mémoire, substitut direct de `BufReader::new(r).lines()`.
pub struct BoundedLines<R: Read> {
    reader: BufReader<R>,
    max_bytes: usize,
}

impl<R: Read> BoundedLines<R> {
    pub fn new(inner: R) -> Self {
        Self::with_limit(inner, MAX_TRANSPORT_LINE_BYTES)
    }

    pub fn with_limit(inner: R, max_bytes: usize) -> Self {
        Self {
            reader: BufReader::new(inner),
            max_bytes,
        }
    }
}

impl<R: Read> Iterator for BoundedLines<R> {
    type Item = io::Result<String>;

    fn next(&mut self) -> Option<Self::Item> {
        match read_bounded_line(&mut self.reader, self.max_bytes) {
            Ok(Some(line)) => Some(Ok(line)),
            Ok(None) => None,
            Err(err) => Some(Err(err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_lines_reads_lf_crlf_and_eof_without_newline() {
        let input = b"{\"a\":1}\n{\"b\":2}\r\n{\"c\":3}";
        let got: Vec<String> = BoundedLines::with_limit(&input[..], 64)
            .collect::<io::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(got, vec!["{\"a\":1}", "{\"b\":2}", "{\"c\":3}"]);
    }

    #[test]
    fn bounded_lines_rejects_oversized_line_without_oom() {
        let oversized = vec![b'x'; 256];
        let mut iter = BoundedLines::with_limit(&oversized[..], 64);
        let err = iter.next().unwrap().unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn read_bounded_line_accepts_exact_limit_and_rejects_plus_one() {
        let ok_data = b"abcd\n";
        let mut r = BufReader::new(&ok_data[..]);
        assert_eq!(
            read_bounded_line(&mut r, 4).unwrap().as_deref(),
            Some("abcd")
        );
        assert_eq!(read_bounded_line(&mut r, 4).unwrap(), None);

        let too_big = b"abcde\n";
        let mut r2 = BufReader::new(&too_big[..]);
        let err = read_bounded_line(&mut r2, 4).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}
