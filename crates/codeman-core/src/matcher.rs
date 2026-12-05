//! File-query matcher with the same semantics as `src/utils/file-query.ts`:
//! case-insensitive substring, or an anchored `*`/`?` glob, never a RegExp.

#[derive(Debug, Clone)]
pub enum FileQueryMatcher {
    Substring {
        needle: String,
        matches_path: bool,
    },
    Glob {
        pattern: Vec<char>,
        matches_path: bool,
    },
}

impl FileQueryMatcher {
    /// Compile a query. `None` mirrors the JS `null` for empty/whitespace or
    /// overlong queries.
    pub fn compile(query: &str) -> Option<Self> {
        let trimmed = query.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 256 {
            return None;
        }
        let matches_path = trimmed.contains('/');
        if trimmed.contains('*') || trimmed.contains('?') {
            Some(Self::Glob {
                pattern: lower_string(trimmed).chars().collect(),
                matches_path,
            })
        } else {
            Some(Self::Substring {
                needle: lower_string(trimmed),
                matches_path,
            })
        }
    }

    pub fn is_match(&self, name: &str, relative_path: &str) -> bool {
        match self {
            Self::Substring {
                needle,
                matches_path,
            } => lower_string(if *matches_path { relative_path } else { name }).contains(needle),
            Self::Glob {
                pattern,
                matches_path,
            } => {
                let text: Vec<char> =
                    lower_string(if *matches_path { relative_path } else { name })
                        .chars()
                        .collect();
                glob_match(pattern, &text)
            }
        }
    }
}

/// Anchored two-pointer wildcard walk, linear space, identical to the JS
/// `globMatch`: `*` spans any run (slashes included), `?` is exactly one char.
fn glob_match(pattern: &[char], text: &[char]) -> bool {
    let mut p = 0usize;
    let mut t = 0usize;
    let mut star_p: Option<usize> = None;
    let mut star_t = 0usize;
    while t < text.len() {
        let pc = pattern.get(p).copied().unwrap_or('\0');
        if pc != '\0' && (pc == '?' || pc == text[t]) {
            p += 1;
            t += 1;
        } else if pc == '*' {
            star_p = Some(p);
            p += 1;
            star_t = t;
        } else if let Some(star) = star_p {
            p = star + 1;
            star_t += 1;
            t = star_t;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

/// JS `toLowerCase()` equivalent for the common ASCII path, with a Unicode
/// fallback so non-ASCII names still match case-insensitively.
pub fn lower_string(value: &str) -> String {
    if value.is_ascii() {
        value.to_ascii_lowercase()
    } else {
        value.to_lowercase()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matcher(query: &str) -> FileQueryMatcher {
        FileQueryMatcher::compile(query).expect("query compiles")
    }

    #[test]
    fn substring_matches_name_or_path() {
        assert!(matcher("WIDGET").is_match("Widget.ts", "src/Widget.ts"));
        assert!(matcher("widget").is_match("Widget.ts", "src/Widget.ts"));
        assert!(matcher("src/wid").is_match("Widget.ts", "src/widget.ts"));
        assert!(!matcher("src/deep").is_match("Widget.ts", "src/widget.ts"));
    }

    #[test]
    fn glob_matches_anchored_and_case_insensitively() {
        assert!(matcher("*.ts").is_match("widget.ts", "src/widget.ts"));
        assert!(matcher("widget-?.ts").is_match("widget-1.ts", "widget-1.ts"));
        assert!(!matcher("widget-?.ts").is_match("widget-12.ts", "widget-12.ts"));
        assert!(!matcher("widget.ts").is_match("widgetXts", "widgetXts"));
        assert!(matcher("widget.*").is_match("widget.ts", "src/widget.ts"));
        assert!(matcher("src/*/widget.ts").is_match("widget.ts", "src/deep/widget.ts"));
    }

    #[test]
    fn glob_does_not_backtrack_exponentially() {
        let query = format!("{}x", "a*".repeat(60));
        let text = "a".repeat(5000);
        assert!(!matcher(&query).is_match(&text, &text));
    }
}
