//! Small, fail-closed CTAP extension subset. No values affect authorization.
//! Definite, shortest encodings only. Bound nesting and input before parsing.
pub(crate) fn valid(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > 987 || bytes[0] >> 5 != 5 {
        return false;
    }
    let mut rest = bytes;
    value(&mut rest, 0).is_some() && rest.is_empty()
}
fn take<'a>(data: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
    let (part, rest) = data.split_at_checked(n)?;
    *data = rest;
    Some(part)
}
fn value(data: &mut &[u8], depth: u8) -> Option<()> {
    if depth > 8 {
        return None;
    }
    let tag = take(data, 1)?[0];
    let kind = tag >> 5;
    let size = match tag & 31 {
        n @ 0..=23 => n as u64,
        n @ 24..=27 => {
            let len = 1usize << (n - 24);
            let num = take(data, len)?
                .iter()
                .fold(0u64, |v, &b| v << 8 | u64::from(b));
            if num < [24, 256, 65536, 4294967296][usize::from(n - 24)] {
                return None;
            }
            num
        }
        _ => return None,
    };
    let n = || usize::try_from(size).ok();
    match kind {
        0 | 1 => {}
        2 => {
            take(data, n()?)?;
        }
        3 => {
            std::str::from_utf8(take(data, n()?)?).ok()?;
        }
        4 => {
            for _ in 0..size {
                value(data, depth + 1)?
            }
        }
        5 => {
            let mut last: &[u8] = &[];
            for _ in 0..size {
                let start = *data;
                if depth == 0 && (start.first()? >> 5 != 3 || start[0] == 0x60) {
                    return None;
                }
                value(data, depth + 1)?;
                let key = &start[..start.len() - data.len()];
                if key <= last {
                    return None;
                }
                last = key;
                value(data, depth + 1)?;
            }
        }
        7 if matches!(size, 20..=22) => {}
        _ => return None,
    }
    Some(())
}
#[test]
fn bounded_map() {
    assert!(valid(b"\xa1\x63prf\xa1\x61a\x82\xf5\x42xy"));
    for bad in [
        &b""[..],
        b"\xa0\x00",
        b"\xbf\xff",
        b"\xa1\x61a",
        b"\xa1\x61a\x18\x01",
        b"\xa2\x61a\x00\x61a\x01",
        b"\xa2\x61b\x00\x61a\x01",
        b"\xa1\x61\xff\x01",
        b"\xa1\x00\x01",
        b"\xa1\x61a\x81\x81\x81\x81\x81\x81\x81\x81\x01",
    ] {
        assert!(!valid(bad))
    }
}
