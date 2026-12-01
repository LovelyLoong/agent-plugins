#!/usr/bin/env node
/**
 * Public-Repository Privacy, Secret, Local-Path & Git-Identity Audit Gate.
 *
 * Scans every tracked/workspace file (excluding .git/) and Git commit metadata
 * to prevent accidental leaks of tokens, private keys, local user paths,
 * private LAN IPs, or unintended commit author emails.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", ".tmp", "coverage"]);

const SECRET_AND_LEAK_RULES = [
  { id: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { id: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { id: "openai_key", re: /\bsk-[A-Za-z0-9_-]{24,}\b/g },
  { id: "google_api_key", re: /\bAIza[0-9A-Za-z\-_]{30,}\b/g },
  { id: "private_key_block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: "windows_user_path", re: /[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+/g },
  { id: "windows_work_path", re: /[A-Za-z]:[\\/]Work[\\/][A-Za-z0-9._-]+/g },
  { id: "posix_home_path", re: /(?:^|[\s"'`(])\/(?:Users|home)\/[A-Za-z0-9._-]+\//g },
  { id: "lan_ipv4_192_168", re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/g },
  { id: "internal_gitlab", re: /\bgitlab-internal\b/gi },
];

function redactMatch(raw) {
  const s = String(raw || "").trim();
  if (s.length <= 8) return "***";
  return `${s.slice(0, 4)}***${s.slice(-2)} (len=${s.length})`;
}

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function isBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function main() {
  const findings = [];
  const files = walkFiles(REPO_ROOT);

  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    if (rel === "scripts/privacy-audit.mjs") continue; // skip self regex patterns
    const buf = fs.readFileSync(file);
    if (isBinary(buf)) continue;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of SECRET_AND_LEAK_RULES) {
        rule.re.lastIndex = 0;
        const m = rule.re.exec(line);
        if (m) {
          findings.push({
            rule: rule.id,
            file: rel,
            line: i + 1,
            match: redactMatch(m[0]),
          });
        }
      }
    }
  }

  // Verify local git author email is noreply / non-corporate
  let localEmail = null;
  let localName = null;
  try {
    localName = execFileSync("git", ["-C", REPO_ROOT, "config", "--local", "user.name"], { encoding: "utf8" }).trim();
    localEmail = execFileSync("git", ["-C", REPO_ROOT, "config", "--local", "user.email"], { encoding: "utf8" }).trim();
    if (!localEmail.endsWith("@users.noreply.github.com")) {
      findings.push({
        rule: "git_local_email_not_noreply",
        file: ".git/config",
        line: 0,
        match: localEmail,
      });
    }
  } catch {
    findings.push({
      rule: "git_local_identity_missing",
      file: ".git/config",
      line: 0,
      match: "local user.name/user.email not configured",
    });
  }

  // Verify all existing commits use noreply email
  try {
    const logOut = execFileSync("git", ["-C", REPO_ROOT, "log", "--format=%H %ae %ce"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (logOut) {
      for (const row of logOut.split(/\r?\n/)) {
        const [sha, ae, ce] = row.trim().split(/\s+/);
        if (ae && !ae.endsWith("@users.noreply.github.com")) {
          findings.push({ rule: "git_commit_author_email", file: sha, line: 0, match: ae });
        }
        if (ce && !ce.endsWith("@users.noreply.github.com")) {
          findings.push({ rule: "git_commit_committer_email", file: sha, line: 0, match: ce });
        }
      }
    }
  } catch {
    // No commits yet is fine before initial commit
  }

  const ok = findings.length === 0;
  console.log(
    JSON.stringify(
      {
        ok,
        filesScanned: files.length,
        gitLocalIdentity: { name: localName, email: localEmail },
        findingsCount: findings.length,
        findings,
      },
      null,
      2
    )
  );
  if (!ok) process.exit(1);
}

main();
