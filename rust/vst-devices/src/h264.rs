//! Annex-B access units → what WebCodecs takes: length-prefixed NAL units and
//! an avcC record. Ported from zoes-device `internal/h264` (MIT).

const IDR: u8 = 5;
const SPS: u8 = 7;
const PPS: u8 = 8;

/// The NAL units of an Annex-B buffer, without start codes.
pub fn split(buf: &[u8]) -> Vec<&[u8]> {
    let mut nals = Vec::new();
    let mut start: Option<usize> = None;
    let mut i = 0;
    while i + 2 < buf.len() {
        if buf[i] == 0 && buf[i + 1] == 0 && buf[i + 2] == 1 {
            if let Some(s) = start {
                // A four-byte start code leaves its first zero on the NAL before it.
                let mut end = i;
                while end > s && buf[end - 1] == 0 {
                    end -= 1;
                }
                nals.push(&buf[s..end]);
            }
            i += 3;
            start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(s) = start {
        nals.push(&buf[s..]);
    }
    nals.retain(|n| !n.is_empty());
    nals
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Params {
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
}

impl Params {
    /// The avcC decoder configuration record, with 4-byte NAL lengths.
    pub fn record(&self) -> Vec<u8> {
        let mut b = vec![1, self.sps[1], self.sps[2], self.sps[3], 0xff, 0xe1];
        b.extend((self.sps.len() as u16).to_be_bytes());
        b.extend(&self.sps);
        b.push(1);
        b.extend((self.pps.len() as u16).to_be_bytes());
        b.extend(&self.pps);
        b
    }

    /// The RFC 6381 codec name, e.g. `avc1.640028`.
    pub fn codec(&self) -> String {
        format!(
            "avc1.{:02x}{:02x}{:02x}",
            self.sps[1], self.sps[2], self.sps[3]
        )
    }
}

/// An access unit split for a decoder.
#[derive(Debug)]
pub struct Unit {
    /// Picture data; empty when the input only carried parameter sets.
    pub avcc: Vec<u8>,
    pub key: bool,
    /// Set when the input carried both an SPS and a PPS.
    pub params: Option<Params>,
}

pub fn convert(annex_b: &[u8]) -> Unit {
    let (mut sps, mut pps) = (None, None);
    let mut avcc = Vec::with_capacity(annex_b.len() + 8);
    let mut key = false;
    for nal in split(annex_b) {
        match nal[0] & 0x1f {
            SPS if nal.len() >= 4 => sps = Some(nal.to_vec()),
            SPS => {}
            PPS => pps = Some(nal.to_vec()),
            kind => {
                key |= kind == IDR;
                avcc.extend((nal.len() as u32).to_be_bytes());
                avcc.extend(nal);
            }
        }
    }
    let params = sps.zip(pps).map(|(sps, pps)| Params { sps, pps });
    Unit { avcc, key, params }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_parameter_sets_from_picture_data() {
        let au = [
            0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 1, 0x65, 0xaa,
        ];
        let unit = convert(&au);
        assert!(unit.key);
        assert_eq!(unit.avcc, [0, 0, 0, 2, 0x65, 0xaa]);
        let params = unit.params.expect("sps and pps");
        assert_eq!(params.codec(), "avc1.640028");
        assert_eq!(
            params.record(),
            [1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xee]
        );
    }

    #[test]
    fn delta_frame_is_not_key() {
        let unit = convert(&[0, 0, 1, 0x41, 0x9a]);
        assert!(!unit.key);
        assert!(unit.params.is_none());
    }
}
