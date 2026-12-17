//! Reads stacked pairs of RGB frames at 25 fps. The caller validates both source clocks.
//! There is no media decoder, model, filesystem access or network client here.

use std::io::{self, Read};

const BYTES: usize = 200 * 120 * 3;
const FRAME_MS: usize = 40;
const MIN_RUN: usize = 5;

/// A channel change of 60 or more counts once per pixel. Flag at 4.5% of the frame.
fn different(left: &[u8], right: &[u8]) -> bool {
    let changed: usize = left
        .as_chunks::<3>()
        .0
        .iter()
        .zip(right.as_chunks::<3>().0.iter())
        .map(|(l, r)| usize::from((l[0].abs_diff(r[0]) >= 60) | (l[1].abs_diff(r[1]) >= 60) | (l[2].abs_diff(r[2]) >= 60)))
        .sum();
    changed * 1000 >= 45 * (BYTES / 3)
}

/// Look for the earliest sustained mismatch, allowing 80 ms of local timing variation.
fn interval(pairs: &[u8]) -> Option<(usize, usize)> {
    let count = pairs.len() / (2 * BYTES);
    let mut start = None;
    for (i, pair) in pairs.as_chunks::<{ 2 * BYTES }>().0.iter().enumerate() {
        let window = i.saturating_sub(2)..(i + 3).min(count);
        let differs = window.into_iter().all(|j| {
            let offset = j * 2 * BYTES;
            different(&pairs[offset..offset + BYTES], &pair[BYTES..])
        });
        if differs {
            start.get_or_insert(i);
        } else if let Some(first) = start.take()
            && i - first >= MIN_RUN
        {
            return Some((first * FRAME_MS, i * FRAME_MS));
        }
    }
    start.filter(|first| count - first >= MIN_RUN).map(|first| (first * FRAME_MS, count * FRAME_MS))
}

/// A short read, an extra byte or a bad frame count must never produce a verdict.
fn read_pairs(reader: impl Read, frames: usize) -> io::Result<Vec<u8>> {
    if !(5..=250).contains(&frames) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let size = frames * 2 * BYTES;
    let mut input = Vec::with_capacity(size + 1);
    reader.take((size + 1) as u64).read_to_end(&mut input)?;
    if input.len() != size {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(input)
}

fn main() -> io::Result<()> {
    let frames = std::env::args().nth(1).and_then(|n| n.parse::<usize>().ok()).ok_or(io::ErrorKind::InvalidInput)?;
    let input = read_pairs(io::stdin().lock(), frames)?;
    match interval(&input) {
        Some((start, end)) => println!("{start} {end}"),
        None => println!("same"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_exactly_the_requested_number_of_pairs() {
        let size = 5 * 2 * BYTES;
        let bytes = vec![0; size + 1];
        assert!(read_pairs(&bytes[..size], 5).is_ok());
        assert!(read_pairs(&bytes[..size - 1], 5).is_err());
        assert!(read_pairs(&bytes[..], 5).is_err());
        assert!(read_pairs(&bytes[..], 4).is_err());
        assert!(read_pairs(&bytes[..], 251).is_err());
    }

    #[test]
    fn channel_and_area_thresholds_are_inclusive() {
        let base = vec![0; BYTES];
        let mut other = vec![59; BYTES];
        other[..1079 * 3].fill(255);
        assert!(!different(&base, &other));
        other[1079 * 3 + 2] = 60;
        assert!(different(&base, &other));
    }

    #[test]
    fn finds_the_first_sustained_change_including_at_the_end() {
        let mut data = vec![0; 13 * 2 * BYTES];
        for i in 8..13 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(60);
        }
        assert_eq!(interval(&data), Some((320, 520)));
        for i in 1..5 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(60);
        }
        assert_eq!(interval(&data), Some((320, 520)));
        data[11 * BYTES..12 * BYTES].fill(60);
        assert_eq!(interval(&data), Some((40, 240)));
    }

    #[test]
    fn accepts_a_two_frame_offset_but_not_three() {
        let mut data = vec![0; 14 * 2 * BYTES];
        for i in 2..10 {
            let val = ((i % 4 + 1) * 60) as u8;
            data[2 * i * BYTES..(2 * i + 1) * BYTES].fill(val);
            data[(2 * i + 5) * BYTES..(2 * i + 6) * BYTES].fill(val);
        }
        assert_eq!(interval(&data), None);
        // A non-repeating single marker cannot be matched three frames out of position.
        data.fill(0);
        for i in 0..5 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(180);
        }
        data[14 * BYTES..15 * BYTES].fill(180);
        assert_eq!(interval(&data), Some((0, 200)));
    }
}
