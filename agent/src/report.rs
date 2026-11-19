//! Prepare the durable and network representations of one heartbeat together.
use anyhow::Result;
use chrono::{DateTime, Utc};
use easymanage_protocol::{
    AgentReport, INVENTORY_CACHE_PROTOCOL_VERSION, SOFTWARE_CACHE_PROTOCOL_VERSION,
    report_inventory,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(crate) struct PreparedReport {
    hot: Value,
    pub node_id: Uuid,
    pub software_at: Option<DateTime<Utc>>,
    pub software: String,
    pub inventory: String,
    pub software_key: String,
    pub inventory_key: String,
}

impl PreparedReport {
    pub fn new(mut report: AgentReport) -> Result<Self> {
        let node_id = report.node_id;
        let software_at = report.metrics.inventory_collected_at;
        // Packages can number in the thousands. Encode the typed list directly,
        // without building a second JSON object tree for each name/version pair.
        let software =
            serde_json::to_string(&std::mem::take(&mut report.metrics.software_packages))?;
        let mut hot = serde_json::to_value(report)?;
        let inventory = serde_json::to_string(&report_inventory::take(&mut hot["metrics"]))?;
        Ok(Self {
            hot,
            node_id,
            software_at,
            software_key: hex::encode(Sha256::digest(software.as_bytes())),
            inventory_key: hex::encode(Sha256::digest(inventory.as_bytes())),
            software,
            inventory,
        })
    }

    pub fn queued(&self) -> Result<String> {
        let mut value = self.hot.clone();
        value["metrics"]
            .as_object_mut()
            .expect("snapshot object")
            .remove("software_packages");
        value["_software_key"] = self.software_key.as_str().into();
        value["_inventory_key"] = self.inventory_key.as_str().into();
        // Older Agents must reject a compact row after a rollback.
        value["_original_protocol"] = value["protocol_version"].clone();
        value["protocol_version"] = INVENTORY_CACHE_PROTOCOL_VERSION.into();
        Ok(serde_json::to_string(&value)?)
    }

    pub fn wire(&self, reuse_software: bool, reuse_inventory: bool) -> Result<Vec<u8>> {
        let mut value = self.hot.clone();
        if reuse_software {
            value["reuse_software_inventory"] = true.into();
            value["protocol_version"] = SOFTWARE_CACHE_PROTOCOL_VERSION.into();
        } else {
            value["metrics"]["software_packages"] = serde_json::from_str(&self.software)?;
        }
        if reuse_inventory {
            value["reuse_inventory"] = self.inventory_key.as_str().into();
            value["protocol_version"] = INVENTORY_CACHE_PROTOCOL_VERSION.into();
        } else {
            report_inventory::restore(
                &mut value["metrics"],
                serde_json::from_str(&self.inventory)?,
            );
        }
        Ok(serde_json::to_vec(&value)?)
    }
}
