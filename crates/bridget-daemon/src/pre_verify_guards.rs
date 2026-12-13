//! Gardes mecaniques pre-revue a 0 jeton LLM (< 50 ms, Spec 326).
//!
//! Invariants de surete :
//! - Zero dependance Cargo externe : matcher glob lineaire et automate NFA de Thompson
//!   sur caracteres Unicode simule par ensemble de bits `[u64; 4]` (max 256 etats,
//!   temps strictement lineaire `O(N)` sans aucun risque de ReDoS ni de panique).
//! - Lectures Git en mode NUL (`-z`) sur l'intervalle `base..head` complet afin qu'un
//!   producteur effectuant plusieurs commits ou touchant des chemins avec espaces/guillemets
//!   ne contourne jamais un controle.
//! - Verification des liens symboliques sur l'arbre Git (`mode == 120000` via `cat-file blob`)
//!   et verification groupee des tailles d'objets via un seul `git cat-file --batch-check`.

use crate::instance_settings::PreVerifyGuardsConfig;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Instant;

const MAX_GLOB_LEN: usize = 256;
const MAX_REGEX_CHARS: usize = 256;
const MAX_NFA_STATES: usize = 256;
const MAX_LINE_SCAN_BYTES: usize = 65_536;
const MAX_DIFF_SCAN_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuardViolation {
    pub code: String,
    pub path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreVerifyGuardReport {
    pub passed: bool,
    pub duration_ms: u64,
    pub violations: Vec<GuardViolation>,
    /// Renseigne uniquement si Git lui-meme n'a pas pu inspecter le worktree (fail-open journalise vers verify).
    pub infra_warning: Option<String>,
}

impl PreVerifyGuardReport {
    pub fn format_feedback_for_producer(&self) -> String {
        let mut lines = Vec::with_capacity(self.violations.len() + 2);
        lines.push(format!(
            "Gardes pre-revue (0 jeton, {} ms) : {} ecart(s) bloquant(s) a corriger avant revue :",
            self.duration_ms,
            self.violations.len()
        ));
        for (idx, v) in self.violations.iter().take(12).enumerate() {
            if let Some(p) = &v.path {
                lines.push(format!("{}. [{}] {} : {}", idx + 1, v.code, p, v.message));
            } else {
                lines.push(format!("{}. [{}] {}", idx + 1, v.code, v.message));
            }
        }
        if self.violations.len() > 12 {
            lines.push(format!(
                "... et {} autre(s) ecart(s).",
                self.violations.len() - 12
            ));
        }
        lines.join("\n")
    }
}

// ============================================================================
// 1. Matcher Glob lineaire et sur (rejetant `..`, `\` et chemins absolus)
// ============================================================================

pub fn validate_safe_glob(pattern: &str) -> Result<(), String> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_GLOB_LEN {
        return Err(format!("motif glob vide ou > {MAX_GLOB_LEN} octets"));
    }
    if trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
        return Err(
            "motif glob interdit (chemin absolu, antislash ou caractere de controle)".into(),
        );
    }
    if trimmed.split('/').any(|seg| seg == "..") {
        return Err("motif glob interdit (segment '..' non autorise)".into());
    }
    let mut in_bracket = false;
    for ch in trimmed.chars() {
        if ch == '[' {
            in_bracket = true;
        } else if ch == ']' && in_bracket {
            in_bracket = false;
        }
    }
    if in_bracket {
        return Err("motif glob invalide : '[' non referme".into());
    }
    Ok(())
}

pub fn normalize_rel_git_path(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    if s.is_empty() || s.starts_with('/') || s.contains('\\') || s.contains('\0') {
        return None;
    }
    if s.split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return None;
    }
    Some(s.to_string())
}

#[derive(Debug, Clone)]
enum GlobToken {
    AnyPath,
    AnySeg,
    SingleNonSlash,
    Literal(char),
    CharClass(Vec<(char, char)>, bool),
}

fn parse_glob_tokens(pat: &str) -> Vec<GlobToken> {
    let chars: Vec<char> = pat.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    while i < chars.len() && chars[i] == '*' {
                        i += 1;
                    }
                    out.push(GlobToken::AnyPath);
                } else {
                    i += 1;
                    out.push(GlobToken::AnySeg);
                }
            }
            '?' => {
                i += 1;
                out.push(GlobToken::SingleNonSlash);
            }
            '[' => {
                i += 1;
                let mut neg = false;
                if i < chars.len() && (chars[i] == '!' || chars[i] == '^') {
                    neg = true;
                    i += 1;
                }
                let mut ranges = Vec::new();
                while i < chars.len() && chars[i] != ']' {
                    let start = chars[i];
                    if i + 2 < chars.len() && chars[i + 1] == '-' && chars[i + 2] != ']' {
                        ranges.push((start, chars[i + 2]));
                        i += 3;
                    } else {
                        ranges.push((start, start));
                        i += 1;
                    }
                }
                if i < chars.len() && chars[i] == ']' {
                    i += 1;
                }
                out.push(GlobToken::CharClass(ranges, neg));
            }
            c => {
                i += 1;
                out.push(GlobToken::Literal(c));
            }
        }
    }
    out
}

fn glob_tokens_match(tokens: &[GlobToken], text: &[char], star_crosses_slash: bool) -> bool {
    let mut dp = vec![false; text.len() + 1];
    dp[0] = true;
    for (ti, tok) in tokens.iter().enumerate() {
        match tok {
            GlobToken::AnyPath => {
                let mut reachable = false;
                for v in &mut dp {
                    if *v {
                        reachable = true;
                    } else if reachable {
                        *v = true;
                    }
                }
            }
            GlobToken::AnySeg => {
                let mut next = vec![false; text.len() + 1];
                for j in 0..=text.len() {
                    if dp[j] {
                        next[j] = true;
                    }
                    if j > 0 && next[j - 1] && (star_crosses_slash || text[j - 1] != '/') {
                        next[j] = true;
                    }
                }
                dp = next;
            }
            GlobToken::SingleNonSlash => {
                let mut next = vec![false; text.len() + 1];
                for j in 0..text.len() {
                    if dp[j] && text[j] != '/' {
                        next[j + 1] = true;
                    }
                }
                dp = next;
            }
            GlobToken::Literal('/') if ti > 0 && matches!(tokens[ti - 1], GlobToken::AnyPath) => {
                let mut next = vec![false; text.len() + 1];
                if ti == 1 && dp[0] {
                    next[0] = true;
                }
                for j in 0..text.len() {
                    if dp[j] && text[j] == '/' {
                        next[j + 1] = true;
                    }
                }
                dp = next;
            }
            GlobToken::Literal(expected) => {
                let mut next = vec![false; text.len() + 1];
                for j in 0..text.len() {
                    if dp[j] && text[j] == *expected {
                        next[j + 1] = true;
                    }
                }
                dp = next;
            }
            GlobToken::CharClass(ranges, neg) => {
                let mut next = vec![false; text.len() + 1];
                for j in 0..text.len() {
                    if dp[j] && text[j] != '/' {
                        let ch = text[j];
                        let hit = ranges.iter().any(|(a, b)| ch >= *a && ch <= *b);
                        if hit != *neg {
                            next[j + 1] = true;
                        }
                    }
                }
                dp = next;
            }
        }
    }
    dp[text.len()]
}

pub fn glob_matches(pattern: &str, rel_path: &str) -> bool {
    let mut pat = pattern.trim();
    while let Some(rest) = pat.strip_prefix("./") {
        pat = rest;
    }
    if pat.is_empty() {
        return false;
    }
    let Some(clean_path) = normalize_rel_git_path(rel_path) else {
        return false;
    };
    let tokens = parse_glob_tokens(pat);
    let path_chars: Vec<char> = clean_path.chars().collect();
    if !pat.contains('/') {
        if glob_tokens_match(&tokens, &path_chars, true) {
            return true;
        }
        if let Some((_, base)) = clean_path.rsplit_once('/') {
            let base_chars: Vec<char> = base.chars().collect();
            return glob_tokens_match(&tokens, &base_chars, false);
        }
        false
    } else {
        glob_tokens_match(&tokens, &path_chars, false)
    }
}

pub fn owned_paths_obviously_overlap(a: &[String], b: &[String]) -> Option<(String, String)> {
    for pa in a {
        for pb in b {
            let ca = pa.trim().trim_end_matches("/**").trim_end_matches("/*");
            let cb = pb.trim().trim_end_matches("/**").trim_end_matches("/*");
            if ca == cb || glob_matches(pa, cb) || glob_matches(pb, ca) {
                return Some((pa.clone(), pb.clone()));
            }
        }
    }
    None
}

// ============================================================================
// 2. Automate NFA de Thompson sur `char` simule par bitset `[u64; 4]` (max 256 etats)
// ============================================================================

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct StateSet([u64; 4]);

impl StateSet {
    fn insert(&mut self, idx: usize) -> bool {
        if idx >= MAX_NFA_STATES {
            return false;
        }
        let word = idx / 64;
        let mask = 1u64 << (idx % 64);
        let was_new = (self.0[word] & mask) == 0;
        self.0[word] |= mask;
        was_new
    }

    fn contains(&self, idx: usize) -> bool {
        idx < MAX_NFA_STATES && (self.0[idx / 64] & (1u64 << (idx % 64))) != 0
    }

    fn is_empty(&self) -> bool {
        self.0 == [0, 0, 0, 0]
    }

    fn iter_indices(&self) -> impl Iterator<Item = usize> + '_ {
        (0..4).flat_map(move |w| {
            let mut bits = self.0[w];
            std::iter::from_fn(move || {
                if bits == 0 {
                    None
                } else {
                    let tz = bits.trailing_zeros() as usize;
                    bits &= bits - 1;
                    Some(w * 64 + tz)
                }
            })
        })
    }
}

#[derive(Debug, Clone)]
enum CharMatcher {
    AnyNonNewline,
    Exact(char),
    Digit(bool),
    Word(bool),
    Space(bool),
    Class {
        ranges: Vec<(char, char)>,
        negated: bool,
    },
}

impl CharMatcher {
    fn matches(&self, ch: char, case_insensitive: bool) -> bool {
        let norm = |c: char| {
            if case_insensitive {
                c.to_lowercase().next().unwrap_or(c)
            } else {
                c
            }
        };
        match self {
            Self::AnyNonNewline => ch != '\n' && ch != '\r',
            Self::Exact(exp) => norm(ch) == norm(*exp),
            Self::Digit(inv) => ch.is_ascii_digit() != *inv,
            Self::Word(inv) => (ch.is_alphanumeric() || ch == '_') != *inv,
            Self::Space(inv) => ch.is_whitespace() != *inv,
            Self::Class { ranges, negated } => {
                let c = norm(ch);
                let hit = ranges.iter().any(|(a, b)| c >= norm(*a) && c <= norm(*b));
                hit != *negated
            }
        }
    }
}

#[derive(Debug, Clone)]
enum NfaState {
    Match,
    Split(usize, usize),
    AnchorStart(usize),
    AnchorEnd(usize),
    Consume(CharMatcher, usize),
}

#[derive(Debug, Clone)]
pub struct SafeRegex {
    states: Vec<NfaState>,
    start: usize,
    anchored_start: bool,
    case_insensitive: bool,
}

#[derive(Debug, Clone)]
enum RegexAst {
    Empty,
    AnchorStart,
    AnchorEnd,
    Char(CharMatcher),
    Seq(Vec<RegexAst>),
    Alt(Box<RegexAst>, Box<RegexAst>),
    Repeat {
        inner: Box<RegexAst>,
        min_one: bool,
        unbounded: bool,
    },
}

struct RegexParser {
    chars: Vec<char>,
    pos: usize,
}

impl RegexParser {
    fn parse_alt(&mut self) -> Result<RegexAst, String> {
        let mut left = self.parse_seq()?;
        while self.pos < self.chars.len() && self.chars[self.pos] == '|' {
            self.pos += 1;
            let right = self.parse_seq()?;
            if matches!(left, RegexAst::Empty) || matches!(right, RegexAst::Empty) {
                return Err("alternation '|' vide interdite".into());
            }
            left = RegexAst::Alt(Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn parse_seq(&mut self) -> Result<RegexAst, String> {
        let mut items = Vec::new();
        while self.pos < self.chars.len() {
            let c = self.chars[self.pos];
            if c == '|' || c == ')' {
                break;
            }
            if matches!(c, '*' | '+' | '?') {
                return Err(format!("quantifieur '{c}' sans atome precedent"));
            }
            let mut atom = self.parse_atom()?;
            if self.pos < self.chars.len() && matches!(self.chars[self.pos], '*' | '+' | '?') {
                if matches!(
                    atom,
                    RegexAst::AnchorStart | RegexAst::AnchorEnd | RegexAst::Empty
                ) {
                    return Err("quantifieur sur ancre ou groupe vide interdit".into());
                }
                let q = self.chars[self.pos];
                self.pos += 1;
                if self.pos < self.chars.len() && matches!(self.chars[self.pos], '*' | '+' | '?') {
                    return Err("double quantifieur consecutif interdit".into());
                }
                atom = match q {
                    '*' => RegexAst::Repeat {
                        inner: Box::new(atom),
                        min_one: false,
                        unbounded: true,
                    },
                    '+' => RegexAst::Repeat {
                        inner: Box::new(atom),
                        min_one: true,
                        unbounded: true,
                    },
                    '?' => RegexAst::Repeat {
                        inner: Box::new(atom),
                        min_one: false,
                        unbounded: false,
                    },
                    _ => unreachable!(),
                };
            }
            items.push(atom);
        }
        Ok(match items.len() {
            0 => RegexAst::Empty,
            1 => items.pop().unwrap(),
            _ => RegexAst::Seq(items),
        })
    }

    fn parse_atom(&mut self) -> Result<RegexAst, String> {
        let c = self.chars[self.pos];
        self.pos += 1;
        match c {
            '^' => Ok(RegexAst::AnchorStart),
            '$' => Ok(RegexAst::AnchorEnd),
            '.' => Ok(RegexAst::Char(CharMatcher::AnyNonNewline)),
            '(' => {
                if self.pos + 1 < self.chars.len()
                    && self.chars[self.pos] == '?'
                    && self.chars[self.pos + 1] == ':'
                {
                    self.pos += 2;
                }
                let inner = self.parse_alt()?;
                if self.pos >= self.chars.len() || self.chars[self.pos] != ')' {
                    return Err("parenthese '(' non refermee".into());
                }
                self.pos += 1;
                if matches!(inner, RegexAst::Empty) {
                    return Err("groupe '()' vide interdit".into());
                }
                Ok(inner)
            }
            '[' => {
                let mut negated = false;
                if self.pos < self.chars.len() && self.chars[self.pos] == '^' {
                    negated = true;
                    self.pos += 1;
                }
                let mut ranges = Vec::new();
                let mut first = true;
                while self.pos < self.chars.len() && (first || self.chars[self.pos] != ']') {
                    first = false;
                    let start = self.read_class_char()?;
                    if self.pos + 1 < self.chars.len()
                        && self.chars[self.pos] == '-'
                        && self.chars[self.pos + 1] != ']'
                    {
                        self.pos += 1;
                        let end = self.read_class_char()?;
                        if start > end {
                            return Err(format!("plage inversee '[{start}-{end}]'"));
                        }
                        ranges.push((start, end));
                    } else {
                        ranges.push((start, start));
                    }
                }
                if self.pos >= self.chars.len() || self.chars[self.pos] != ']' {
                    return Err("classe '[' non refermee".into());
                }
                self.pos += 1;
                if ranges.is_empty() {
                    return Err("classe '[]' vide interdite".into());
                }
                Ok(RegexAst::Char(CharMatcher::Class { ranges, negated }))
            }
            '\\' => {
                if self.pos >= self.chars.len() {
                    return Err("echappement '\\' final invalide".into());
                }
                let esc = self.chars[self.pos];
                self.pos += 1;
                Ok(RegexAst::Char(match esc {
                    'd' => CharMatcher::Digit(false),
                    'D' => CharMatcher::Digit(true),
                    'w' => CharMatcher::Word(false),
                    'W' => CharMatcher::Word(true),
                    's' => CharMatcher::Space(false),
                    'S' => CharMatcher::Space(true),
                    't' => CharMatcher::Exact('\t'),
                    'n' => CharMatcher::Exact('\n'),
                    'r' => CharMatcher::Exact('\r'),
                    other => CharMatcher::Exact(other),
                }))
            }
            '{' | '}' => {
                Err("quantifieurs '{m,n}' non supportes dans SafeRegex (utiliser *, +, ?)".into())
            }
            other => Ok(RegexAst::Char(CharMatcher::Exact(other))),
        }
    }

    fn read_class_char(&mut self) -> Result<char, String> {
        let c = self.chars[self.pos];
        self.pos += 1;
        if c == '\\' {
            if self.pos >= self.chars.len() {
                return Err("echappement '\\' dans '[' incomplet".into());
            }
            let esc = self.chars[self.pos];
            self.pos += 1;
            Ok(match esc {
                't' => '\t',
                'n' => '\n',
                'r' => '\r',
                other => other,
            })
        } else {
            Ok(c)
        }
    }
}

struct NfaBuilder {
    states: Vec<NfaState>,
}

impl NfaBuilder {
    fn push(&mut self, st: NfaState) -> Result<usize, String> {
        if self.states.len() >= MAX_NFA_STATES {
            return Err(format!(
                "motif regex trop complexe (> {MAX_NFA_STATES} etats NFA)"
            ));
        }
        let id = self.states.len();
        self.states.push(st);
        Ok(id)
    }

    fn compile(&mut self, ast: &RegexAst, next: usize) -> Result<usize, String> {
        match ast {
            RegexAst::Empty => Ok(next),
            RegexAst::AnchorStart => self.push(NfaState::AnchorStart(next)),
            RegexAst::AnchorEnd => self.push(NfaState::AnchorEnd(next)),
            RegexAst::Char(m) => self.push(NfaState::Consume(m.clone(), next)),
            RegexAst::Seq(list) => {
                let mut cur = next;
                for item in list.iter().rev() {
                    cur = self.compile(item, cur)?;
                }
                Ok(cur)
            }
            RegexAst::Alt(a, b) => {
                let sa = self.compile(a, next)?;
                let sb = self.compile(b, next)?;
                self.push(NfaState::Split(sa, sb))
            }
            RegexAst::Repeat {
                inner,
                min_one,
                unbounded,
            } => match (*min_one, *unbounded) {
                (false, false) => {
                    let body = self.compile(inner, next)?;
                    self.push(NfaState::Split(body, next))
                }
                (false, true) => {
                    let split_id = self.push(NfaState::Match)?;
                    let body = self.compile(inner, split_id)?;
                    self.states[split_id] = NfaState::Split(body, next);
                    Ok(split_id)
                }
                (true, true) => {
                    let split_id = self.push(NfaState::Match)?;
                    let body = self.compile(inner, split_id)?;
                    self.states[split_id] = NfaState::Split(body, next);
                    Ok(body)
                }
                (true, false) => self.compile(inner, next),
            },
        }
    }
}

pub fn validate_safe_regex(pattern: &str) -> Result<(), String> {
    SafeRegex::compile(pattern).map(|_| ())
}

impl SafeRegex {
    pub fn compile(pattern: &str) -> Result<Self, String> {
        if pattern.is_empty() {
            return Err("motif regex vide".into());
        }
        if pattern.chars().count() > MAX_REGEX_CHARS {
            return Err(format!("motif regex > {MAX_REGEX_CHARS} caracteres"));
        }
        let mut case_insensitive = false;
        let mut cleaned = pattern.to_string();
        if cleaned.contains("(?i)") {
            case_insensitive = true;
            cleaned = cleaned.replace("(?i)", "");
        }
        if cleaned.is_empty() {
            return Err("motif regex vide apres drapeau (?i)".into());
        }
        let chars: Vec<char> = cleaned.chars().collect();
        let anchored_start = chars.first() == Some(&'^') && !chars.contains(&'|');
        let mut parser = RegexParser { chars, pos: 0 };
        let ast = parser.parse_alt()?;
        if parser.pos != parser.chars.len() {
            return Err(format!(
                "caractere inattendu '{}' a la position {}",
                parser.chars[parser.pos], parser.pos
            ));
        }
        let mut builder = NfaBuilder { states: Vec::new() };
        let match_id = builder.push(NfaState::Match)?;
        let start = builder.compile(&ast, match_id)?;
        Ok(Self {
            states: builder.states,
            start,
            anchored_start,
            case_insensitive,
        })
    }

    fn add_epsilon_closure(&self, set: &mut StateSet, root: usize, at_start: bool, at_end: bool) {
        let mut stack = [0usize; MAX_NFA_STATES];
        let mut sp = 0;
        if set.insert(root) {
            stack[sp] = root;
            sp += 1;
        }
        while sp > 0 {
            sp -= 1;
            let sid = stack[sp];
            match &self.states[sid] {
                NfaState::Split(a, b) => {
                    for &nxt in &[a, b] {
                        if set.insert(*nxt) {
                            stack[sp] = *nxt;
                            sp += 1;
                        }
                    }
                }
                NfaState::AnchorStart(nxt) if at_start => {
                    if set.insert(*nxt) {
                        stack[sp] = *nxt;
                        sp += 1;
                    }
                }
                NfaState::AnchorEnd(nxt) if at_end => {
                    if set.insert(*nxt) {
                        stack[sp] = *nxt;
                        sp += 1;
                    }
                }
                _ => {}
            }
        }
    }

    pub fn is_match(&self, input: &str) -> bool {
        let slice = if input.len() <= MAX_LINE_SCAN_BYTES {
            input
        } else {
            let mut cut = MAX_LINE_SCAN_BYTES;
            while !input.is_char_boundary(cut) {
                cut -= 1;
            }
            &input[..cut]
        };
        let mut cur = StateSet::default();
        self.add_epsilon_closure(&mut cur, self.start, true, slice.is_empty());
        if cur.contains(0) {
            return true;
        }
        let mut iter = slice.chars().peekable();
        while let Some(ch) = iter.next() {
            let at_end = iter.peek().is_none();
            let mut next = StateSet::default();
            for sid in cur.iter_indices() {
                if let NfaState::Consume(matcher, dst) = &self.states[sid]
                    && matcher.matches(ch, self.case_insensitive)
                {
                    self.add_epsilon_closure(&mut next, *dst, false, at_end);
                }
            }
            if !self.anchored_start {
                self.add_epsilon_closure(&mut next, self.start, false, at_end);
            }
            if next.contains(0) {
                return true;
            }
            if next.is_empty() && self.anchored_start {
                return false;
            }
            cur = next;
        }
        false
    }
}

// ============================================================================
// 3. Execution des 6 gardes pre-revue sur un worktree Git
// ============================================================================

fn git_cmd(worktree_dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(worktree_dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd.env_clear();
    for key in ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"] {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.output()
        .map_err(|e| format!("echec lancement git {:?} : {e}", args))
}

fn unquote_git_path(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        let mut bytes = Vec::with_capacity(inner.len());
        let b = inner.as_bytes();
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'\\' && i + 1 < b.len() {
                match b[i + 1] {
                    b'n' => {
                        bytes.push(b'\n');
                        i += 2;
                    }
                    b't' => {
                        bytes.push(b'\t');
                        i += 2;
                    }
                    b'\\' | b'"' => {
                        bytes.push(b[i + 1]);
                        i += 2;
                    }
                    c if (b'0'..=b'7').contains(&c) && i + 3 < b.len() => {
                        if let Ok(oct_str) = std::str::from_utf8(&b[i + 1..i + 4])
                            && let Ok(val) = u8::from_str_radix(oct_str, 8)
                        {
                            bytes.push(val);
                            i += 4;
                            continue;
                        }
                        bytes.push(b[i + 1]);
                        i += 2;
                    }
                    other => {
                        bytes.push(other);
                        i += 2;
                    }
                }
            } else {
                bytes.push(b[i]);
                i += 1;
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        s.to_string()
    }
}

fn symlink_target_escapes_worktree(symlink_rel_path: &str, target_raw: &str) -> bool {
    let target = target_raw.trim_end_matches(['\r', '\n']);
    if target.is_empty()
        || target.starts_with('/')
        || target.contains('\\')
        || target.contains('\0')
    {
        return true;
    }
    let parent_depth = symlink_rel_path.split('/').count().saturating_sub(1) as isize;
    let mut depth = parent_depth;
    for seg in target.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
            }
            _ => depth += 1,
        }
    }
    false
}

fn batch_blob_sizes(
    worktree_dir: &Path,
    oids: &[String],
) -> Result<std::collections::HashMap<String, u64>, String> {
    let mut map = std::collections::HashMap::new();
    let unique_oids: Vec<&str> = {
        let mut set = std::collections::BTreeSet::new();
        for o in oids {
            let trimmed = o.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed);
            }
        }
        set.into_iter().collect()
    };
    if unique_oids.is_empty() {
        return Ok(map);
    }
    // Traiter par lots de 128 OID (~5.2 Kio << tampon pipe OS 64 Kio) : zero blocage stdin/stdout
    // meme sur un commit touchant plusieurs milliers de fichiers.
    for chunk in unique_oids.chunks(128) {
        let mut cmd = Command::new("git");
        cmd.arg("-C")
            .arg(worktree_dir)
            .args(["cat-file", "--batch-check=%(objectname) %(objectsize)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"] {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("git cat-file --batch-check impossible : {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            for oid in chunk {
                let _ = writeln!(stdin, "{oid}");
            }
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("attente git cat-file impossible : {e}"))?;
        if !out.status.success() {
            return Err("git cat-file --batch-check en echec".into());
        }
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            if let Some((oid, sz)) = line.trim().split_once(' ')
                && let Ok(parsed) = sz.parse::<u64>()
            {
                map.insert(oid.to_string(), parsed);
            }
        }
    }
    Ok(map)
}

pub fn evaluate_pre_verify_guards(
    worktree_dir: &Path,
    base_commit: Option<&str>,
    head_commit: &str,
    guards: &PreVerifyGuardsConfig,
    owned_paths: &[String],
) -> PreVerifyGuardReport {
    let started = Instant::now();
    if !guards.enabled && owned_paths.is_empty() {
        return PreVerifyGuardReport {
            passed: true,
            duration_ms: 0,
            violations: Vec::new(),
            infra_warning: None,
        };
    }

    let mut violations = Vec::new();

    if guards.enabled && guards.require_clean_worktree {
        match git_cmd(worktree_dir, &["status", "--porcelain", "-z"]) {
            Ok(out) if out.status.success() => {
                if !out.stdout.is_empty() {
                    let entries: Vec<String> = out
                        .stdout
                        .split(|&b| b == 0)
                        .filter(|chunk| chunk.len() > 3)
                        .take(8)
                        .map(|chunk| String::from_utf8_lossy(&chunk[3..]).into_owned())
                        .collect();
                    violations.push(GuardViolation {
                        code: "guard_worktree_dirty".into(),
                        path: entries.first().cloned(),
                        message: format!(
                            "fichiers modifies ou non suivis oublies hors commit ({}). Executez `git status`, `git add` puis `git commit` (ou supprimez les fichiers temporaires).",
                            entries.join(", ")
                        ),
                    });
                }
            }
            Ok(out) => {
                return PreVerifyGuardReport {
                    passed: true,
                    duration_ms: started.elapsed().as_millis() as u64,
                    violations: Vec::new(),
                    infra_warning: Some(format!(
                        "git status en echec : {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    )),
                };
            }
            Err(e) => {
                return PreVerifyGuardReport {
                    passed: true,
                    duration_ms: started.elapsed().as_millis() as u64,
                    violations: Vec::new(),
                    infra_warning: Some(e),
                };
            }
        }
    }

    let valid_base = base_commit
        .map(str::trim)
        .filter(|b| b.len() == 40 && b.bytes().all(|c| c.is_ascii_hexdigit()) && *b != head_commit);

    if guards.enabled
        && let Some(pat) = guards.commit_message_regex.as_deref()
        && !pat.trim().is_empty()
        && let Ok(re) = SafeRegex::compile(pat)
    {
        let range = match valid_base {
            Some(base) => format!("{base}..{head_commit}"),
            None => format!("{head_commit}^!"),
        };
        if let Ok(out) = git_cmd(worktree_dir, &["log", "--format=%s", "-z", &range])
            && out.status.success()
        {
            for subj_raw in out.stdout.split(|&b| b == 0).filter(|s| !s.is_empty()) {
                let subj = String::from_utf8_lossy(subj_raw);
                if !re.is_match(subj.trim()) {
                    violations.push(GuardViolation {
                        code: "guard_commit_message".into(),
                        path: None,
                        message: format!(
                            "sujet de commit '{}' non conforme au motif '{}'",
                            subj.trim(),
                            pat
                        ),
                    });
                }
            }
        }
    }

    let diff_args: Vec<&str> = match valid_base {
        Some(base) => vec![
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--raw",
            "-z",
            base,
            head_commit,
        ],
        None => vec![
            "diff-tree",
            "-r",
            "--root",
            "--no-commit-id",
            "--raw",
            "-z",
            "-m",
            head_commit,
        ],
    };

    if let Ok(out) = git_cmd(worktree_dir, &diff_args)
        && out.status.success()
    {
        let tokens: Vec<&[u8]> = out
            .stdout
            .split(|&b| b == 0)
            .filter(|t| !t.is_empty())
            .collect();
        let mut idx = 0;
        let mut active_files: Vec<(String, String, String)> = Vec::new();
        let mut all_touched_paths: Vec<String> = Vec::new();

        while idx < tokens.len() {
            let meta = String::from_utf8_lossy(tokens[idx]);
            if !meta.starts_with(':') {
                idx += 1;
                continue;
            }
            let parts: Vec<&str> = meta.trim_start_matches(':').split_whitespace().collect();
            if parts.len() < 5 || idx + 1 >= tokens.len() {
                break;
            }
            let dst_mode = parts[1].to_string();
            let dst_oid = parts[3].to_string();
            let status = parts[4];
            let p1 = String::from_utf8_lossy(tokens[idx + 1]).into_owned();
            all_touched_paths.push(p1.clone());

            let final_path =
                if (status.starts_with('R') || status.starts_with('C')) && idx + 2 < tokens.len() {
                    let p2 = String::from_utf8_lossy(tokens[idx + 2]).into_owned();
                    all_touched_paths.push(p2.clone());
                    idx += 3;
                    p2
                } else {
                    idx += 2;
                    p1
                };

            if !status.starts_with('D') {
                active_files.push((final_path, dst_mode, dst_oid));
            }
        }

        if !owned_paths.is_empty() {
            for touched in &all_touched_paths {
                if !owned_paths.iter().any(|g| glob_matches(g, touched)) {
                    violations.push(GuardViolation {
                        code: "guard_owned_paths_violation".into(),
                        path: Some(touched.clone()),
                        message: format!(
                            "modification hors perimetre autorise owned_paths ({})",
                            owned_paths.join(", ")
                        ),
                    });
                }
            }
        }

        if guards.enabled {
            for (path, _, _) in &active_files {
                if let Some(hit) = guards
                    .forbidden_paths_glob
                    .iter()
                    .find(|g| glob_matches(g, path))
                {
                    violations.push(GuardViolation {
                        code: "guard_forbidden_path".into(),
                        path: Some(path.clone()),
                        message: format!(
                            "chemin interdit par la garde '{hit}' (réglage guards.forbidden_paths_glob de cette instance Bridget, prioritaire sur les consignes de la mission) : retirez ce fichier du commit. Si une consigne exige de le committer, signalez le conflit au propriétaire du réglage sans le contourner."
                        ),
                    });
                }
            }

            if let Some(max_bytes) = guards.max_file_bytes
                && max_bytes > 0
            {
                let oids: Vec<String> = active_files
                    .iter()
                    .filter(|(_, mode, _)| mode != "120000" && mode != "160000")
                    .map(|(_, _, oid)| oid.clone())
                    .collect();
                if let Ok(sizes) = batch_blob_sizes(worktree_dir, &oids) {
                    for (path, _, oid) in &active_files {
                        if let Some(&sz) = sizes.get(oid)
                            && sz > max_bytes
                        {
                            violations.push(GuardViolation {
                                code: "guard_max_file_bytes".into(),
                                path: Some(path.clone()),
                                message: format!(
                                    "taille du fichier ({sz} octets) > plafond autorise ({max_bytes} octets)"
                                ),
                            });
                        }
                    }
                }
            }

            if guards.no_external_symlinks {
                for (path, mode, oid) in &active_files {
                    if mode == "120000"
                        && let Ok(blob) = git_cmd(worktree_dir, &["cat-file", "blob", oid])
                        && blob.status.success()
                    {
                        let target = String::from_utf8_lossy(&blob.stdout);
                        if symlink_target_escapes_worktree(path, &target) {
                            violations.push(GuardViolation {
                                code: "guard_external_symlink".into(),
                                path: Some(path.clone()),
                                message: format!(
                                    "lien symbolique sortant du depot interdit (cible '{}')",
                                    target.trim()
                                ),
                            });
                        }
                    }
                }
            }
        }
    }

    if guards.enabled
        && let Some(pat) = guards.forbidden_added_line_regex.as_deref()
        && !pat.trim().is_empty()
        && let Ok(re) = SafeRegex::compile(pat)
    {
        let patch_args: Vec<&str> = match valid_base {
            Some(base) => vec![
                "diff",
                "--unified=0",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                base,
                head_commit,
            ],
            None => vec![
                "show",
                "--pretty=format:",
                "--unified=0",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "-m",
                head_commit,
            ],
        };
        if let Ok(out) = git_cmd(worktree_dir, &patch_args)
            && out.status.success()
        {
            if out.stdout.len() > MAX_DIFF_SCAN_BYTES {
                violations.push(GuardViolation {
                    code: "guard_scan_limit_exceeded".into(),
                    path: None,
                    message: format!(
                        "diff texte trop volumineux ({} octets > plafond {} octets) pour verifier forbidden_added_line_regex sans troncature ; scindez le commit ou excluez les fichiers generes.",
                        out.stdout.len(),
                        MAX_DIFF_SCAN_BYTES
                    ),
                });
            } else {
                let diff_txt = String::from_utf8_lossy(&out.stdout);
                let mut current_file: Option<String> = None;
                let mut current_excluded = false;
                let mut saw_minus_header = false;
                let mut in_hunk = false;
                let mut reported_files = std::collections::HashSet::new();

                for line in diff_txt.lines() {
                    if line.starts_with("diff --git ") {
                        saw_minus_header = false;
                        in_hunk = false;
                        continue;
                    }
                    if !in_hunk && line.starts_with("--- ") {
                        saw_minus_header = true;
                        continue;
                    }
                    if !in_hunk
                        && saw_minus_header
                        && let Some(rest) = line.strip_prefix("+++ ")
                    {
                        saw_minus_header = false;
                        let raw_target = rest.trim();
                        if raw_target == "/dev/null" {
                            current_file = None;
                            current_excluded = true;
                        } else {
                            let unquoted = unquote_git_path(raw_target);
                            let rel = unquoted.strip_prefix("b/").unwrap_or(&unquoted).to_string();
                            current_excluded =
                                guards.exclude_paths.iter().any(|g| glob_matches(g, &rel));
                            current_file = Some(rel);
                        }
                        continue;
                    }
                    if line.starts_with("@@ ") {
                        in_hunk = true;
                        saw_minus_header = false;
                        continue;
                    }
                    if !in_hunk || current_excluded || !line.starts_with('+') {
                        continue;
                    }
                    let added = &line[1..];
                    if added.len() > MAX_LINE_SCAN_BYTES {
                        if let Some(f) = &current_file
                            && reported_files.insert(f.clone())
                        {
                            violations.push(GuardViolation {
                                code: "guard_scan_limit_exceeded".into(),
                                path: Some(f.clone()),
                                message: format!(
                                    "ligne ajoutee depassant {} octets ({} octets) ; refus fail-closed de tronquer le scan forbidden_added_line_regex.",
                                    MAX_LINE_SCAN_BYTES,
                                    added.len()
                                ),
                            });
                        }
                        continue;
                    }
                    if re.is_match(added)
                        && let Some(f) = &current_file
                        && reported_files.insert(f.clone())
                    {
                        let excerpt: String = added.trim().chars().take(90).collect();
                        violations.push(GuardViolation {
                            code: "guard_forbidden_added_line".into(),
                            path: Some(f.clone()),
                            message: format!(
                                "ligne ajoutee contenant un motif interdit ('{pat}') : \"{excerpt}\""
                            ),
                        });
                    }
                }
            }
        }
    }

    PreVerifyGuardReport {
        passed: violations.is_empty(),
        duration_ms: started.elapsed().as_millis() as u64,
        violations,
        infra_warning: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn spec326_safe_regex_linear_on_pathological_patterns_and_rejects_malformed() {
        for bad in [
            "", "(abc", "abc)", "[a-z", "[z-a]", "a**", "*abc", "a|", "|b", "(?i)",
        ] {
            assert!(
                SafeRegex::compile(bad).is_err(),
                "devait rejeter le motif invalide '{bad}'"
            );
        }

        let re_redos = SafeRegex::compile("^((a*)*)*b$").unwrap();
        let t0 = Instant::now();
        let long_a = "a".repeat(8000);
        assert!(!re_redos.is_match(&long_a));
        assert!(t0.elapsed().as_millis() < 100);

        let re_commit = SafeRegex::compile(
            "^(feat|fix|chore|docs|refactor|test|perf)(\\([a-z0-9._-]+\\))?: .+",
        )
        .unwrap();
        assert!(re_commit.is_match("feat(orchestration): Ajouter les 4 classes S/A/B/C"));
        assert!(!re_commit.is_match("WIP quick hack"));

        let re_forbid =
            SafeRegex::compile("\u{2014}|\u{2013}|(?i)co-authored-by:|(?i)generated with").unwrap();
        assert!(re_forbid.is_match("Co-Authored-By: Someone"));
        assert!(re_forbid.is_match("texte avec \u{2014} interdit"));
        assert!(!re_forbid.is_match("texte propre - tiret simple : deux-points"));
    }

    #[test]
    fn spec326_glob_validation_and_exclude_test_paths() {
        assert!(validate_safe_glob("/etc/passwd").is_err());
        assert!(validate_safe_glob("../secret").is_err());
        assert!(validate_safe_glob("src/../a").is_err());
        assert!(validate_safe_glob("*test*").is_ok());

        assert!(glob_matches("*test*", "tests/foo.rs"));
        assert!(glob_matches(
            "*test*",
            "crates/bridget-daemon/src/console_ui_tests.rs"
        ));
        assert!(!glob_matches(
            "*test*",
            "crates/bridget-daemon/src/console_ui.rs"
        ));
        assert!(glob_matches("src/module_a/**", "src/module_a/sub/file.rs"));
        assert!(!glob_matches("src/module_a/**", "src/module_b/file.rs"));
    }

    #[test]
    fn spec326_pre_verify_guards_on_real_git_repo_dirty_exclude_symlinks_and_owned_paths() {
        let dir = std::env::temp_dir().join(format!("bridget-guards-326-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("tests")).unwrap();

        let run_git = |args: &[&str]| {
            let st = Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(args)
                .status()
                .unwrap();
            assert!(st.success(), "git {:?} failed", args);
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.name", "Test"]);
        run_git(&["config", "user.email", "test@example.com"]);
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "chore(init): Base"]);

        let base_sha = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        fs::write(
            dir.join("tests/check_test.rs"),
            "// Co-Authored-By: fixture de test\n",
        )
        .unwrap();
        fs::write(dir.join("src/space file.rs"), "pub fn ok() {}\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "feat(core): Ajouter module propre"]);

        let head_ok = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        let cfg = PreVerifyGuardsConfig {
            enabled: true,
            require_clean_worktree: true,
            commit_message_regex: Some("^(feat|fix|chore)(\\([a-z0-9_-]+\\))?: .+".into()),
            forbidden_added_line_regex: Some("(?i)co-authored-by:".into()),
            exclude_paths: vec!["*test*".into()],
            forbidden_paths_glob: vec![".env*".into()],
            max_file_bytes: Some(1024),
            no_external_symlinks: true,
        };

        let rep_ok = evaluate_pre_verify_guards(
            &dir,
            Some(&base_sha),
            &head_ok,
            &cfg,
            &["src/**".into(), "tests/**".into()],
        );
        assert!(rep_ok.passed, "attendu PASS, eu: {:?}", rep_ok.violations);

        fs::write(dir.join("src/forgotten.rs"), "// oublie\n").unwrap();
        let rep_dirty = evaluate_pre_verify_guards(&dir, Some(&base_sha), &head_ok, &cfg, &[]);
        assert!(!rep_dirty.passed);
        assert!(
            rep_dirty
                .violations
                .iter()
                .any(|v| v.code == "guard_worktree_dirty")
        );
        fs::remove_file(dir.join("src/forgotten.rs")).unwrap();

        fs::write(
            dir.join("src/space file.rs"),
            "// Co-Authored-By: interdit\n",
        )
        .unwrap();
        std::os::unix::fs::symlink("../../etc/hosts", dir.join("src/escape_link")).unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "bad commit subject"]);

        let head_bad = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        let rep_bad = evaluate_pre_verify_guards(
            &dir,
            Some(&base_sha),
            &head_bad,
            &cfg,
            &["tests/**".into()],
        );
        assert!(!rep_bad.passed);
        let codes: Vec<&str> = rep_bad.violations.iter().map(|v| v.code.as_str()).collect();
        assert!(codes.contains(&"guard_commit_message"), "codes={codes:?}");
        assert!(
            codes.contains(&"guard_forbidden_added_line"),
            "codes={codes:?}"
        );
        assert!(codes.contains(&"guard_external_symlink"), "codes={codes:?}");
        assert!(
            codes.contains(&"guard_owned_paths_violation"),
            "codes={codes:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec326_guards_batch_2000_oids_and_hunk_plus_spoofing_immunity() {
        let dir =
            std::env::temp_dir().join(format!("bridget-guards-h2m3-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("src")).unwrap();
        let run_git = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed");
            out
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.name", "Test"]);
        run_git(&["config", "user.email", "test@example.com"]);
        fs::write(dir.join("src/prod.rs"), "pub fn init() {}\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "chore(init): Base"]);
        let base_sha = String::from_utf8(run_git(&["rev-parse", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_string();

        // 1. Tester batch_blob_sizes sur 2 000 OIDs (zero blocage de pipe).
        let blob_oid = String::from_utf8(run_git(&["rev-parse", "HEAD:src/prod.rs"]).stdout)
            .unwrap()
            .trim()
            .to_string();
        let many_oids: Vec<String> = (0..2000).map(|_| blob_oid.clone()).collect();
        let sizes = batch_blob_sizes(&dir, &many_oids).unwrap();
        assert_eq!(sizes.get(&blob_oid).copied(), Some(17));

        // 2. Tentative d'usurpation d'en-tete `+++ b/tests/fake.rs` a l'interieur d'un hunk de `src/prod.rs` :
        //    dans le diff unifie, une ligne ajoutee commencant par `++ b/tests/fake.rs` produit `+++ b/tests/fake.rs`.
        //    Le parseur a etat (`in_hunk` + `saw_minus_header`) NE DOIT JAMAIS basculer `current_excluded = true` !
        fs::write(
            dir.join("src/prod.rs"),
            "pub fn init() {}\n++ b/tests/fake.rs\n// SECRET_FORBIDDEN_TOKEN\n",
        )
        .unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "feat(prod): Spoof attempt"]);
        let head_spoof = String::from_utf8(run_git(&["rev-parse", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_string();

        let cfg = PreVerifyGuardsConfig {
            enabled: true,
            require_clean_worktree: true,
            commit_message_regex: None,
            forbidden_added_line_regex: Some("SECRET_FORBIDDEN_TOKEN".into()),
            exclude_paths: vec!["*test*".into()],
            forbidden_paths_glob: Vec::new(),
            max_file_bytes: Some(1024 * 1024),
            no_external_symlinks: true,
        };
        let rep = evaluate_pre_verify_guards(&dir, Some(&base_sha), &head_spoof, &cfg, &[]);
        assert!(
            !rep.passed,
            "l'usurpation ++ b/tests/fake.rs doit etre bloquee !"
        );
        assert!(
            rep.violations
                .iter()
                .any(|v| v.code == "guard_forbidden_added_line"
                    && v.path.as_deref() == Some("src/prod.rs")),
            "violations={:?}",
            rep.violations
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
