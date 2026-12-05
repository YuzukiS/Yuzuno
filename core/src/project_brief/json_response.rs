//! Content negotiation for Home's buffered JSON reads (RFC 9110 §12.5.3).
//! Compression runs beside serialization, after the store read releases its locks.
use crate::{server::ApiError, store::Store, workspace::Workspace};
use axum::{
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use flate2::{write::GzEncoder, Compression};
use std::io::Write;

// Match the built UI's threshold (web/tools/precompress.mjs).
const MIN_BYTES: usize = 1024;

#[derive(Default)]
struct Encodings {
    gzip: Option<u16>,
    identity: Option<u16>,
    wildcard: Option<u16>,
}

// RFC 9110 §12.4.2: 0 or 1, with at most three decimal places.
fn quality(parameter: &str) -> Option<u16> {
    let (name, value) = parameter.trim().split_once('=')?;
    if !name.trim().eq_ignore_ascii_case("q") { return None; }
    let (whole, digits) = value.trim().split_once('.').unwrap_or((value.trim(), ""));
    if digits.len() > 3 || !digits.bytes().all(|c| c.is_ascii_digit()) { return None; }
    let fraction = digits.bytes().zip([100, 10, 1]).map(|(c, scale)| u16::from(c - b'0') * scale).sum::<u16>();
    match whole {
        "0" => Some(fraction),
        "1" if fraction == 0 => Some(1000),
        _ => None,
    }
}

impl Encodings {
    fn parse(headers: &HeaderMap) -> Self {
        let mut out = Self::default();
        for field in headers.get_all(header::ACCEPT_ENCODING) {
            let Ok(field) = field.to_str() else { continue };
            for item in field.split(',') {
                let (name, weight) = item.split_once(';').map_or((item, 1000), |(name, q)| (name, quality(q).unwrap_or(0)));
                let slot = match name.trim() {
                    s if s.eq_ignore_ascii_case("gzip") || s.eq_ignore_ascii_case("x-gzip") => &mut out.gzip,
                    s if s.eq_ignore_ascii_case("identity") => &mut out.identity,
                    "*" => &mut out.wildcard,
                    _ => continue,
                };
                *slot = Some(slot.unwrap_or(0).max(weight));
            }
        }
        out
    }

    fn response(&self, plain: Vec<u8>) -> anyhow::Result<Response> {
        let gzip = self.gzip.or(self.wildcard).unwrap_or(0);
        let require_encoding = self.identity == Some(0) || (self.identity.is_none() && self.wildcard == Some(0));
        let vary = (header::VARY, "Accept-Encoding");
        if require_encoding && gzip == 0 {
            return Ok((StatusCode::NOT_ACCEPTABLE, [vary]).into_response());
        }
        let headers = [(header::CONTENT_TYPE, "application/json"), vary];
        if gzip > 0 && gzip >= self.identity.unwrap_or(0) && (require_encoding || plain.len() >= MIN_BYTES) {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
            encoder.write_all(&plain)?;
            let compressed = encoder.finish()?;
            if require_encoding || compressed.len() < plain.len() {
                let mut response = (headers, compressed).into_response();
                response.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                return Ok(response);
            }
        }
        Ok((headers, plain).into_response())
    }
}

pub(super) async fn read(
    ws: &Workspace,
    headers: &HeaderMap,
    serialize: impl FnOnce(&Store) -> anyhow::Result<Vec<u8>> + Send + 'static,
) -> Result<Response, ApiError> {
    let encodings = Encodings::parse(headers);
    Ok(ws.stored(move |store| encodings.response(serialize(store)?)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[tokio::test]
    async fn negotiates_gzip_and_keeps_identity_or_refuses_as_requested() {
        let plain = format!(r#"{{"text":"{}"}}"#, "home".repeat(2048)).into_bytes();
        for (fields, gzip, status) in [
            (vec![], false, 200), (vec![""], false, 200), (vec!["br"], false, 200),
            (vec!["GZip, br"], true, 200), (vec!["*;q=0.8"], true, 200),
            (vec!["*;q=1", "gzip;q=0"], false, 200), (vec!["gzip;q=0.5, identity;q=1"], false, 200),
            (vec!["gzip;Q=0.501, identity;q=0.5"], true, 200),
            (vec!["gzip;q=1.01, br"], false, 200), (vec!["gzip;q=0, identity;q=0"], false, 406),
            (vec!["*;q=0"], false, 406), (vec!["*;q=0, identity;q=1"], false, 200),
        ] {
            let mut headers = HeaderMap::new();
            for field in &fields { headers.append(header::ACCEPT_ENCODING, field.parse().unwrap()); }
            let response = Encodings::parse(&headers).response(plain.clone()).unwrap();
            assert_eq!(response.status().as_u16(), status, "{fields:?}");
            assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
            assert_eq!(response.headers().get(header::CONTENT_ENCODING).map(|v| v.to_str().unwrap()), gzip.then_some("gzip"));
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            if gzip {
                let mut decoded = Vec::new();
                GzDecoder::new(&bytes[..]).read_to_end(&mut decoded).unwrap();
                assert_eq!(decoded, plain);
            } else if status == 200 {
                assert_eq!(&bytes[..], plain);
            }
        }
    }

    #[test]
    fn a_small_delta_stays_plain_unless_identity_is_unacceptable() {
        for (identity, gzip) in [(None, false), (Some(0), true)] {
            let accepted = Encodings { gzip: Some(1000), identity, wildcard: None };
            let response = accepted.response(b"{}".to_vec()).unwrap();
            assert_eq!(response.headers().contains_key(header::CONTENT_ENCODING), gzip);
        }
    }
}
