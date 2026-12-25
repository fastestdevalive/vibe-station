//! The smallest MP4 (H.264, one video track) a player needs. Samples are written
//! as they arrive and the index after them, so [`Mp4::finish`] must run.

use std::io::SeekFrom;
use std::sync::Arc;

use tokio::fs::File;
use tokio::io::{AsyncSeekExt, AsyncWriteExt, BufWriter};

use crate::stream::StreamConfig;

/// Ticks per second.
pub const TIMESCALE: u32 = 90_000;

struct Sample {
    size: u32,
    /// Ticks since the first sample.
    at: u64,
    key: bool,
    /// Which of [`Mp4::descriptions`] decodes it.
    description: usize,
}

/// A run of samples with one description.
struct Chunk {
    offset: u32,
    samples: u32,
    description: usize,
}

pub struct Mp4 {
    file: BufWriter<File>,
    /// One per picture format: a rotation changes it.
    descriptions: Vec<Arc<StreamConfig>>,
    samples: Vec<Sample>,
    bytes: u64,
}

fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let len = 8 + parts.iter().map(|p| p.len()).sum::<usize>();
    let mut out = Vec::with_capacity(len);
    out.extend((len as u32).to_be_bytes());
    out.extend(kind);
    parts.iter().for_each(|p| out.extend_from_slice(p));
    out
}

fn words(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_be_bytes()).collect()
}

/// A box that starts with a zero version and flags, then 32-bit values.
fn table(kind: &[u8; 4], values: &[u32]) -> Vec<u8> {
    boxed(kind, &[&words(&[0]), &words(values)])
}

fn file_type() -> Vec<u8> {
    boxed(
        b"ftyp",
        &[b"isom", &words(&[512]), b"isom", b"iso2", b"avc1", b"mp41"],
    )
}

fn sample_entry(config: &StreamConfig) -> Vec<u8> {
    let mut entry = vec![0, 0, 0, 0, 0, 0, 0, 1];
    entry.extend([0; 16]);
    entry.extend((config.width as u16).to_be_bytes());
    entry.extend((config.height as u16).to_be_bytes());
    // 72 dpi, one frame per sample, no compressor name, 24-bit colour.
    entry.extend(words(&[0x48_0000, 0x48_0000, 0]));
    entry.extend([0, 1]);
    entry.extend([0; 32]);
    entry.extend([0, 0x18, 0xff, 0xff]);
    entry.extend(boxed(b"avcC", &[&config.params.record()]));
    boxed(b"avc1", &[&entry])
}

/// `mdat` with a 64-bit size, patched at the end.
const MDAT_HEADER: u64 = 16;

impl Mp4 {
    /// Starts the file.
    pub async fn create(file: File) -> std::io::Result<Self> {
        let mut file = BufWriter::new(file);
        file.write_all(&file_type()).await?;
        file.write_all(&[0, 0, 0, 1]).await?;
        file.write_all(b"mdat").await?;
        file.write_all(&0u64.to_be_bytes()).await?;
        Ok(Self {
            file,
            descriptions: Vec::new(),
            samples: Vec::new(),
            bytes: 0,
        })
    }

    /// Picture bytes written so far.
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// One access unit of length-prefixed NAL units, shown from tick `at`.
    pub async fn push(
        &mut self,
        avcc: &[u8],
        at: u64,
        key: bool,
        config: &Arc<StreamConfig>,
    ) -> std::io::Result<()> {
        let known = self.descriptions.iter().position(|d| d == config);
        let description = known.unwrap_or_else(|| {
            self.descriptions.push(Arc::clone(config));
            self.descriptions.len() - 1
        });
        self.file.write_all(avcc).await?;
        self.samples.push(Sample {
            size: avcc.len() as u32,
            at,
            key,
            description,
        });
        self.bytes += avcc.len() as u64;
        Ok(())
    }

    /// Writes the index; the last picture is shown until tick `end`.
    pub async fn finish(mut self, end: u64) -> std::io::Result<()> {
        let moov = self.index(end);
        self.file.write_all(&moov).await?;
        let size_at = file_type().len() as u64 + 8;
        self.file.seek(SeekFrom::Start(size_at)).await?;
        let size = MDAT_HEADER + self.bytes;
        self.file.write_all(&size.to_be_bytes()).await?;
        self.file.flush().await
    }

    fn chunks(&self) -> Vec<Chunk> {
        let mut chunks: Vec<Chunk> = Vec::new();
        let mut offset = file_type().len() as u32 + MDAT_HEADER as u32;
        for sample in &self.samples {
            match chunks.last_mut() {
                Some(c) if c.description == sample.description => c.samples += 1,
                _ => chunks.push(Chunk {
                    offset,
                    samples: 1,
                    description: sample.description,
                }),
            }
            offset += sample.size;
        }
        chunks
    }

    fn index(&self, end: u64) -> Vec<u8> {
        let count = self.samples.len() as u32;
        let starts = self.samples.iter().map(|s| s.at);
        let ends = starts.clone().skip(1).chain([end]);
        let durations: Vec<u32> = starts
            .zip(ends)
            .map(|(from, to)| u32::try_from(to.saturating_sub(from)).unwrap_or(u32::MAX))
            .collect();
        let total = durations.iter().fold(0u32, |sum, d| sum.saturating_add(*d));
        let (width, height) = self
            .descriptions
            .first()
            .map_or((0, 0), |d| (d.width, d.height));
        let matrix = words(&[0x1_0000, 0, 0, 0, 0x1_0000, 0, 0, 0, 0x4000_0000]);

        let mut stts = vec![count];
        durations.iter().for_each(|d| stts.extend([1, *d]));
        let keys: Vec<u32> = (1..=count)
            .zip(&self.samples)
            .filter_map(|(n, s)| s.key.then_some(n))
            .collect();
        let mut stss = vec![keys.len() as u32];
        stss.extend(keys);
        let mut stsz = vec![0, count];
        stsz.extend(self.samples.iter().map(|s| s.size));
        let chunks = self.chunks();
        let mut stsc = vec![chunks.len() as u32];
        let mut stco = vec![chunks.len() as u32];
        for (n, chunk) in (1..).zip(&chunks) {
            stsc.extend([n, chunk.samples, chunk.description as u32 + 1]);
            stco.push(chunk.offset);
        }
        let mut described = words(&[0, self.descriptions.len() as u32]);
        self.descriptions
            .iter()
            .for_each(|d| described.extend(sample_entry(d)));
        let stsd = boxed(b"stsd", &[&described]);

        let stbl = boxed(
            b"stbl",
            &[
                &stsd,
                &table(b"stts", &stts),
                &table(b"stss", &stss),
                &table(b"stsc", &stsc),
                &table(b"stsz", &stsz),
                &table(b"stco", &stco),
            ],
        );
        let url = boxed(b"url ", &[&words(&[1])]);
        let dinf = boxed(b"dinf", &[&boxed(b"dref", &[&words(&[0, 1]), &url])]);
        let vmhd = boxed(b"vmhd", &[&words(&[1, 0, 0])]);
        let minf = boxed(b"minf", &[&vmhd, &dinf, &stbl]);
        // Language `und`.
        let mdhd = table(b"mdhd", &[0, 0, TIMESCALE, total, 0x55c4_0000]);
        let hdlr = boxed(
            b"hdlr",
            &[&words(&[0, 0]), b"vide", &words(&[0, 0, 0]), b"video\0"],
        );
        let mdia = boxed(b"mdia", &[&mdhd, &hdlr, &minf]);
        let tkhd = boxed(
            b"tkhd",
            &[
                // Enabled and shown.
                &words(&[7, 0, 0, 1, 0, total, 0, 0, 0, 0]),
                &matrix,
                &words(&[width << 16, height << 16]),
            ],
        );
        let trak = boxed(b"trak", &[&tkhd, &mdia]);
        let mvhd = boxed(
            b"mvhd",
            &[
                &words(&[0, 0, 0, TIMESCALE, total, 0x1_0000, 0x0100_0000, 0, 0]),
                &matrix,
                &words(&[0, 0, 0, 0, 0, 0, 2]),
            ],
        );
        boxed(b"moov", &[&mvhd, &trak])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::h264::Params;

    fn config(width: u32, height: u32) -> Arc<StreamConfig> {
        let params = Params {
            sps: vec![0x67, 0x64, 0, width as u8],
            pps: vec![0x68, 0xee],
        };
        Arc::new(StreamConfig {
            params,
            width,
            height,
        })
    }

    /// The 32-bit values of the first `kind` box, after version and flags.
    fn values(data: &[u8], kind: &[u8; 4]) -> Vec<u32> {
        let at = data.windows(4).position(|w| w == kind).expect("box");
        let size = u32::from_be_bytes(data[at - 4..at].try_into().expect("size")) as usize;
        data[at + 8..at - 4 + size]
            .chunks_exact(4)
            .map(|w| u32::from_be_bytes(w.try_into().expect("word")))
            .collect()
    }

    #[tokio::test]
    async fn a_rotation_starts_a_new_chunk_with_its_own_description() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("r.mp4");
        let file = File::create(&path).await.expect("file");
        let mut mp4 = Mp4::create(file).await.expect("start");
        let (upright, turned) = (config(360, 800), config(800, 360));
        for (at, shape) in [&upright, &upright, &turned, &upright].iter().enumerate() {
            mp4.push(&[0; 10], at as u64, true, shape)
                .await
                .expect("push");
        }
        mp4.finish(4).await.expect("finish");
        let data = std::fs::read(path).expect("read");
        assert_eq!(values(&data, b"stsd")[0], 2);
        // (first chunk, samples, description) per chunk.
        assert_eq!(values(&data, b"stsc"), [3, 1, 2, 1, 2, 1, 2, 3, 1, 1]);
        let first = file_type().len() as u32 + MDAT_HEADER as u32;
        assert_eq!(values(&data, b"stco"), [3, first, first + 20, first + 30]);
    }
}
