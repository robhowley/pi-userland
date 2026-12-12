use pi_chronicles::Chronicles;
use serde_json::json;
use std::fs;
use tempfile::TempDir;

#[test]
fn history_status_excludes_only_the_direct_okf_directory() {
    let tmp = TempDir::new().unwrap();
    let index = tmp.path().join("index");
    let source = tmp.path().join("history.jsonl");
    fs::write(
        &source,
        concat!(
            "{\"type\":\"session\",\"version\":3,\"id\":\"status\",\"cwd\":\"/test/project\"}\n",
            "{\"type\":\"message\",\"id\":\"a\",\"message\":{\"role\":\"user\",\"content\":\"status test\"}}\n",
        ),
    )
    .unwrap();
    let mut chronicles = Chronicles::open(&index).unwrap();
    let sync = chronicles
        .handle(json!({"op":"sync","paths":[source]}))
        .unwrap();
    assert_eq!(sync["sources"][0]["status"], "indexed", "{sync}");

    let mut expected = chronicles.handle(json!({"op":"status"})).unwrap();
    assert_eq!(expected["sourceCount"], 1);
    assert_eq!(expected["entryCount"], 2);
    assert_eq!(
        expected["indexDir"],
        index.canonicalize().unwrap().to_str().unwrap()
    );
    let initial_size = expected["sizeBytes"].as_u64().unwrap();
    assert!(initial_size > 0);

    let okf = index.join("okf");
    fs::write(&okf, [0; 11]).unwrap();
    expected["sizeBytes"] = json!(initial_size + 11);
    assert_eq!(chronicles.handle(json!({"op":"status"})).unwrap(), expected);
    fs::remove_file(&okf).unwrap();

    fs::create_dir_all(okf.join("cache")).unwrap();
    fs::write(okf.join("cache/payload"), vec![0; 1024 * 1024]).unwrap();
    fs::create_dir_all(index.join("other/okf")).unwrap();
    fs::write(index.join("other/okf/retained"), [0; 37]).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&source, index.join("other/source-link")).unwrap();

    expected["sizeBytes"] = json!(initial_size + 37);
    assert_eq!(chronicles.handle(json!({"op":"status"})).unwrap(), expected);
}
