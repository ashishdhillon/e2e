//! Reads stacked pairs of RGB frames at 25 fps. The caller validates both source clocks.
//! There is no media decoder, model, filesystem access or network client here.

use std::io::{self, Read};

type Pixel = [u8; 3];
const PIXELS: usize = 200 * 120;
const BYTES: usize = PIXELS * 3;
const FRAME_MS: usize = 40;
const MIN_RUN: usize = 5;
const MOTION_DELTA: u8 = 80;

fn changed(a: &Pixel, b: &Pixel, limit: u8) -> bool {
    (a[0].abs_diff(b[0]) >= limit) | (a[1].abs_diff(b[1]) >= limit) | (a[2].abs_diff(b[2]) >= limit)
}

/// Use the union so motion missing from either side still counts.
fn moving_pixels(pixels: &[Pixel]) -> Vec<usize> {
    let frames = pixels.as_chunks::<PIXELS>().0;
    let mut active = vec![false; PIXELS];
    // Stacked frames alternate between the reference and candidate. Compare each with its own first frame.
    for (frame, first) in frames[2..].iter().zip(frames[..2].iter().cycle()) {
        let full = active.iter_mut().zip(first).zip(frame).fold(true, |all, ((flag, a), b)| {
            *flag |= changed(a, b, MOTION_DELTA);
            all & *flag
        });
        if full {
            break;
        }
    }
    active.iter().enumerate().filter_map(|(i, &flag)| flag.then_some(i)).collect()
}

/// Compare 5% of moving pixels or 4.5% of the full image. Count each pixel once.
fn different(left: &[Pixel], right: &[Pixel], moving: Option<&[usize]>) -> bool {
    if let Some(indices) = moving {
        let count: usize = indices.iter().map(|&i| usize::from(changed(&left[i], &right[i], MOTION_DELTA))).sum();
        return !indices.is_empty() && count * 20 >= indices.len();
    }
    let count: usize = left.iter().zip(right).map(|(l, r)| usize::from(changed(l, r, 60))).sum();
    count * 1000 >= 45 * PIXELS
}

/// Match in both directions. An absent transition and an extra one get the same timing tolerance.
fn interval(pairs: &[u8], motion_only: bool) -> Option<(usize, usize)> {
    let pixels = pairs.as_chunks::<3>().0;
    let count = pixels.len() / (2 * PIXELS);
    let moving = motion_only.then(|| moving_pixels(pixels));
    let frame = |side: usize, index: usize| {
        let start = (2 * index + side) * PIXELS;
        &pixels[start..start + PIXELS]
    };
    let mut start = None;
    for i in 0..count {
        let unmatched = |side| (i.saturating_sub(2)..(i + 3).min(count)).all(|j| different(frame(side, i), frame(1 - side, j), moving.as_deref()));
        if unmatched(0) || unmatched(1) {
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
    let mut args = std::env::args().skip(1);
    let frames = args.next().and_then(|n| n.parse::<usize>().ok()).ok_or(io::ErrorKind::InvalidInput)?;
    let motion_only = match args.next().as_deref() {
        None | Some("frames") => false,
        Some("motion") => true,
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    let input = read_pairs(io::stdin().lock(), frames)?;
    match interval(&input, motion_only) {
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
        let base = vec![[0; 3]; PIXELS];
        let mut other = vec![[59; 3]; PIXELS];
        other[..1079].fill([255; 3]);
        assert!(!different(&base, &other, None));
        other[1079][2] = 60;
        assert!(different(&base, &other, None));
    }

    #[test]
    fn finds_the_first_sustained_change_including_at_the_end() {
        let mut data = vec![0; 13 * 2 * BYTES];
        for i in 8..13 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(60);
        }
        assert_eq!(interval(&data, false), Some((320, 520)));
        for i in 1..5 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(60);
        }
        assert_eq!(interval(&data, false), Some((320, 520)));
        data[11 * BYTES..12 * BYTES].fill(60);
        assert_eq!(interval(&data, false), Some((40, 240)));
    }

    #[test]
    fn accepts_a_two_frame_offset_but_not_three() {
        let mut data = vec![0; 14 * 2 * BYTES];
        for i in 2..10 {
            let val = ((i % 4 + 1) * 60) as u8;
            data[2 * i * BYTES..(2 * i + 1) * BYTES].fill(val);
            data[(2 * i + 5) * BYTES..(2 * i + 6) * BYTES].fill(val);
        }
        assert_eq!(interval(&data, false), None);
        // A non-repeating single marker cannot be matched three frames out of position.
        data.fill(0);
        for i in 0..5 {
            data[(2 * i + 1) * BYTES..(2 * i + 2) * BYTES].fill(180);
        }
        data[14 * BYTES..15 * BYTES].fill(180);
        assert_eq!(interval(&data, false), Some((0, 200)));
    }

    #[test]
    fn missing_and_extra_transitions_have_the_same_interval() {
        for side in [0, 1] {
            for frames in [4, 5, 8, 12] {
                let mut data = vec![0; 22 * 2 * BYTES];
                for i in 5..5 + frames {
                    let pos = (2 * i + side) * BYTES;
                    data[pos..pos + BYTES].fill(255);
                }
                let expected = (frames >= 5).then_some((200, 200 + 40 * frames));
                assert_eq!(interval(&data, false), expected);
                assert_eq!(interval(&data, true), expected);
            }
        }
    }

    #[test]
    fn motion_sees_a_small_missing_movement_and_ignores_a_static_recolor() {
        let mut data = vec![0; 12 * 2 * BYTES];
        for i in 0..12 {
            data[(2 * i + 1) * BYTES + 900..(2 * i + 2) * BYTES].fill(200);
        }
        assert_eq!(interval(&data, false), Some((0, 480)));
        assert_eq!(interval(&data, true), None);
        for i in 3..9 {
            data[2 * i * BYTES..2 * i * BYTES + 900].fill(80);
        }
        assert_eq!(interval(&data, true), Some((120, 360)));
        for i in 3..9 {
            data[(2 * i + 1) * BYTES..(2 * i + 1) * BYTES + 900].fill(80);
        }
        assert_eq!(interval(&data, true), None);
    }

    #[test]
    fn motion_threshold_counts_five_percent_of_active_pixels() {
        let base = [[0; 3]; 100];
        let active: Vec<_> = (0..100).collect();
        let mut other = [[79; 3]; 100];
        other[..4].fill([255; 3]);
        assert!(!different(&base, &other, Some(&active)));
        other[4][2] = 80;
        assert!(different(&base, &other, Some(&active)));
    }
}
