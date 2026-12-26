//! Google accounts for Sheets destinations, and AI setup. Connecting an
//! account, choosing a spreadsheet from Drive and AI setup answer an API key
//! with 202 `{ approval }`; the raw answer is returned so the caller can tell
//! an approval from a result.

use anyhow::Result;
use serde_json::{Value, json};

use super::{ApiClient, endpoint_path};

impl ApiClient {
    pub async fn google_connections(&self) -> Result<Value> {
        self.require_auth()?;
        self.get("/api/integrations/google/connections")
            .await?
            .json()
    }

    pub async fn google_connect(&self) -> Result<Value> {
        self.require_auth()?;
        self.post("/api/integrations/google/start", &json!({}))
            .await?
            .json()
    }

    pub async fn google_pick(&self, connection_id: &str) -> Result<Value> {
        self.require_auth()?;
        self.post(
            "/api/integrations/google/pick",
            &json!({ "connectionId": connection_id }),
        )
        .await?
        .json()
    }

    pub async fn google_tabs(&self, connection_id: &str, spreadsheet_id: &str) -> Result<Value> {
        self.require_auth()?;
        self.get(&format!(
            "/api/integrations/google/spreadsheets?connectionId={}&spreadsheetId={}",
            crate::util::url::encode(connection_id),
            crate::util::url::encode(spreadsheet_id)
        ))
        .await?
        .json()
    }

    pub async fn google_create_spreadsheet(&self, input: &Value) -> Result<Value> {
        self.require_auth()?;
        self.post("/api/integrations/google/spreadsheets", input)
            .await?
            .json()
    }

    pub async fn google_disconnect(&self, connection_id: &str) -> Result<()> {
        self.require_auth()?;
        self.delete(&format!(
            "/api/integrations/google/connections/{}",
            crate::util::url::encode(connection_id)
        ))
        .await?;
        Ok(())
    }

    pub async fn ai_status(&self, slug: &str) -> Result<Value> {
        self.require_auth()?;
        self.get(&format!("{}/layouts/assist", endpoint_path(slug)))
            .await?
            .json()
    }

    pub async fn ai_setup(&self, slug: &str, input: &Value) -> Result<Value> {
        self.require_auth()?;
        self.post(&format!("{}/layouts/assist", endpoint_path(slug)), input)
            .await?
            .json()
    }
}
