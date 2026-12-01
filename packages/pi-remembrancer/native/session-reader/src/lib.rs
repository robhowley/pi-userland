mod error;
mod filesystem;
mod js_string;
mod json;
mod request;
mod session;

/// JSON-in/JSON-out keeps the boundary small and preserves JavaScript strings,
/// including unpaired surrogates, without N-API coercion of retained fields.
#[cfg_attr(feature = "napi-addon", napi_derive::napi(js_name = "readSession"))]
pub fn read_session(request_json: String) -> String {
    // The addon runs inside Pi's process. No Rust unwind may cross this boundary,
    // including if an unforeseen parser defect encounters an adversarial log.
    let result = std::panic::catch_unwind(|| {
        request::Request::parse(&request_json).and_then(|request| session::read(&request))
    })
    .unwrap_or_else(|_| {
        Err(error::Failure::plain(
            "Native session reader failed unexpectedly",
        ))
    });
    let mut output = String::new();
    match result {
        Ok(tree) => tree.write_json(&mut output),
        Err(error) => error.write_json(&mut output),
    }
    output
}
