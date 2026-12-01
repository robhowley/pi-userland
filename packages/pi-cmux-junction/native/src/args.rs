use serde_json::Value;
use std::{collections::HashMap, path::PathBuf};

#[derive(Debug, Clone)]
pub struct Args {
    pub lock: PathBuf,
    pub listen: PathBuf,
    pub ledger: PathBuf,
    pub cmux_socket: String,
    pub workspace: String,
    pub description_reservation: Option<Value>,
}

impl Args {
    pub fn parse(args: &[String]) -> Result<Self, String> {
        if args.len() != 10 && args.len() != 12 {
            return Err("invalid coordinator arguments".into());
        }
        let allowed = [
            "--lock",
            "--listen",
            "--ledger",
            "--cmux-socket",
            "--workspace",
            "--description-reservation",
        ];
        let mut values = HashMap::new();
        for pair in args.chunks_exact(2) {
            if !allowed.contains(&pair[0].as_str())
                || pair[1].is_empty()
                || values.insert(pair[0].as_str(), pair[1].as_str()).is_some()
            {
                return Err("invalid coordinator arguments".into());
            }
        }
        let required = |key| {
            values
                .get(key)
                .copied()
                .ok_or_else(|| "missing coordinator argument".to_string())
        };
        let workspace = required("--workspace")?.to_string();
        if !crate::lifecycle_protocol::valid_identity(&Value::String(workspace.clone())) {
            return Err("invalid coordinator target".into());
        }
        let cmux_socket = required("--cmux-socket")?.to_string();
        let description_reservation = values
            .get("--description-reservation")
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|value| crate::description::validate_reservation(&value, Some(&workspace)))
            .filter(|value| {
                value["socketPath"].as_str()
                    == Some(crate::projection::normalize_path(&cmux_socket).as_str())
            });
        Ok(Self {
            lock: required("--lock")?.into(),
            listen: required("--listen")?.into(),
            ledger: required("--ledger")?.into(),
            cmux_socket,
            workspace,
            description_reservation,
        })
    }
    pub fn target(&self) -> Value {
        serde_json::json!({"socketPath":self.cmux_socket,"workspaceId":self.workspace})
    }
}
