//! A `string | false` setting decodes both shapes: `false` turns the setting off and must not fail the whole config.

use opencode_api_types::types::{ConfigEntryDocumentInfoExperimental, ConfigEntryDocumentInfoExperimentalAdvisorModel};

#[test]
fn advisor_model_decodes_a_model_or_false() {
    let off: ConfigEntryDocumentInfoExperimental = serde_json::from_str(r#"{"advisor_model":false}"#).unwrap();
    assert_eq!(off.advisor_model, Some(ConfigEntryDocumentInfoExperimentalAdvisorModel::Bool(false)));
    let on: ConfigEntryDocumentInfoExperimental =
        serde_json::from_str(r#"{"advisor_model":"anthropic/claude-opus-5-5"}"#).unwrap();
    assert_eq!(
        on.advisor_model,
        Some(ConfigEntryDocumentInfoExperimentalAdvisorModel::String("anthropic/claude-opus-5-5".into()))
    );
}
