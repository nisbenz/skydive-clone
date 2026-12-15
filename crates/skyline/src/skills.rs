use std::path::{Path, PathBuf};
use crate::types::SkillDefinition;

pub fn load_skills_from_dir(dir: &Path) -> Vec<SkillDefinition> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let file_path = if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("md") {
            Some(path)
        } else if path.is_dir() {
            let candidate = path.join("SKILL.md");
            if candidate.exists() {
                Some(candidate)
            } else {
                None
            }
        } else {
            None
        };

        if let Some(fp) = file_path {
            if let Ok(raw) = std::fs::read_to_string(&fp) {
                if let Some(skill) = parse_skill_md(&raw, &fp) {
                    out.push(skill);
                }
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

pub fn parse_skill_md(raw: &str, source: &Path) -> Option<SkillDefinition> {
    let mut id = String::new();
    let mut name = String::new();
    let mut description = String::from("Custom desktop skill");
    let mut triggers = Vec::new();
    let mut enabled = true;
    let body: String;

    if let Some(rest) = raw.strip_prefix("---\n").or_else(|| raw.strip_prefix("---\r\n")) {
        if let Some(end_idx) = rest.find("\n---") {
            let fm = &rest[..end_idx];
            body = rest[end_idx + 4..].trim().to_string();
            for line in fm.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim().to_lowercase();
                    let val = v.trim().trim_matches(|c| c == '"' || c == '\'');
                    match key.as_str() {
                        "id" => id = val.to_string(),
                        "name" => name = val.to_string(),
                        "description" => description = val.to_string(),
                        "triggers" => {
                            triggers = val
                                .split(',')
                                .map(|s| s.trim().to_lowercase())
                                .filter(|s| !s.is_empty())
                                .collect();
                        }
                        "enabled" => enabled = val != "false",
                        _ => {}
                    }
                }
            }
        } else {
            body = raw.trim().to_string();
        }
    } else {
        body = raw.trim().to_string();
    }

    if body.is_empty() {
        return None;
    }

    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("skill")
        .to_lowercase();
    if id.is_empty() {
        id = stem.clone();
    }
    if name.is_empty() {
        name = stem;
    }

    Some(SkillDefinition {
        id,
        name,
        description,
        triggers,
        instructions: body,
        source_path: source.display().to_string(),
        enabled,
    })
}

pub fn match_skills_for_goal(skills: &[SkillDefinition], goal: &str) -> Vec<SkillDefinition> {
    let lower = goal.to_lowercase();
    skills
        .iter()
        .filter(|s| s.enabled && s.triggers.iter().any(|t| lower.contains(t)))
        .cloned()
        .collect()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MemoryTurn {
    pub timestamp: u64,
    pub goal: String,
    pub summary: String,
    pub actions_count: usize,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct MemoryFile {
    turns: Vec<MemoryTurn>,
    facts: Vec<String>,
}

pub struct LocalMemoryStore {
    path: PathBuf,
    persist: bool,
    data: MemoryFile,
}

impl LocalMemoryStore {
    pub fn new(path: PathBuf, persist: bool) -> Self {
        let data = if persist {
            std::fs::read_to_string(&path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            MemoryFile::default()
        };
        Self { path, persist, data }
    }

    pub fn set_persist(&mut self, enabled: bool) {
        self.persist = enabled;
    }

    pub fn record_turn(&mut self, turn: MemoryTurn) {
        self.data.turns.push(turn);
        if self.data.turns.len() > 50 {
            let drain = self.data.turns.len() - 50;
            self.data.turns.drain(0..drain);
        }
        self.save();
    }

    pub fn context_snippet(&self, max_turns: usize) -> String {
        let mut lines = Vec::new();
        if !self.data.facts.is_empty() {
            lines.push("User preferences:".to_string());
            for f in self.data.facts.iter().rev().take(8).rev() {
                lines.push(format!("- {}", f));
            }
        }
        let start = self.data.turns.len().saturating_sub(max_turns);
        if !self.data.turns[start..].is_empty() {
            lines.push("Recent tasks:".to_string());
            for t in &self.data.turns[start..] {
                lines.push(format!("- {} -> {}", t.goal, t.summary));
            }
        }
        lines.join("\n")
    }

    fn save(&self) {
        if !self.persist {
            return;
        }
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&self.data) {
            let _ = std::fs::write(&self.path, json);
        }
    }
}
