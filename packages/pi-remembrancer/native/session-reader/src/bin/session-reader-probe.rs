//! JSON-lines protocol for differential/fuzz tests without an N-API host.
use std::io::{self, BufRead, Write};

fn main() -> io::Result<()> {
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let response = pi_remembrancer_session_reader::read_session(line?);
        writeln!(output, "{response}")?;
        output.flush()?;
    }
    Ok(())
}
