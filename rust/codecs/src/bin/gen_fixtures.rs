// Fixture generator for the codecs kernel tests: writes the committed
// test/fixtures/codecs/{small.png,small.jpg} — a deterministic 64×64 smooth
// gradient (nonzero variance per channel, JPEG-friendly frequencies, each
// file well under the 5 kB cap). Not built for wasm32 (feature-gated bin);
// regenerate with:
//   cargo run --release --manifest-path rust/codecs/Cargo.toml \
//     --features fixtures -- test/fixtures/codecs

use image::{ImageBuffer, ImageFormat, Rgb};

const SIZE: u32 = 64;

fn pattern() -> ImageBuffer<Rgb<u8>, Vec<u8>> {
    ImageBuffer::from_fn(SIZE, SIZE, |x, y| {
        let (x, y) = (x as f64, y as f64);
        let r = 30.0 + x * 3.2;
        let g = 220.0 - y * 2.6;
        let b = 80.0 + 60.0 * (x * 0.10).sin() * (y * 0.08).cos() + (x + y) * 0.8;
        Rgb([
            r.clamp(0.0, 255.0) as u8,
            g.clamp(0.0, 255.0) as u8,
            b.clamp(0.0, 255.0) as u8,
        ])
    })
}

fn main() {
    let dir = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "test/fixtures/codecs".to_string());
    std::fs::create_dir_all(&dir).expect("fixture dir");
    let img = pattern();
    img.save_with_format(format!("{dir}/small.png"), ImageFormat::Png)
        .expect("write small.png");
    img.save_with_format(format!("{dir}/small.jpg"), ImageFormat::Jpeg)
        .expect("write small.jpg");
    for name in ["small.png", "small.jpg"] {
        let bytes = std::fs::metadata(format!("{dir}/{name}")).expect("stat").len();
        println!("{name}: {bytes} bytes");
    }
}
