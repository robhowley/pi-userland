fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments == ["--version"] {
        println!("pi-junction-coordinator {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let args = match junction_coordinator::args::Args::parse(&arguments) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("create coordinator event loop");
    if let Err(error) = runtime.block_on(junction_coordinator::runtime::run(args)) {
        eprintln!("coordinator: {error}");
        std::process::exit(1);
    }
}
