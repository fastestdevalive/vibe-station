//! Tests for `open_page_file` (5 gates), `add_assets` (rules 2–4, cap) and
//! asset re-keying on artifact merge.

mod common;

use std::io::Read;
use std::os::unix::fs::symlink;
use std::path::Path;

use common::Env;
use vst_artifacts::{AddError, PageGrant, PageReadError, PAGE_FILE_MAX_BYTES};
use vst_types::artifacts::ScopeKey;

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

async fn add_artifact(env: &Env, path: &Path) -> (String, String) {
    let resp = env
        .handle
        .add_by_token("sess-a", vec![s(path)])
        .await
        .unwrap();
    let artifact = resp.results[0].artifact.as_ref().expect("artifact row");
    (artifact.id.clone(), artifact.path.clone())
}

async fn read_page(page: &vst_artifacts::PageFile) -> String {
    let mut file = page.file.as_ref();
    let mut out = String::new();
    file.read_to_string(&mut out).unwrap();
    out
}

// ── Repo grant ───────────────────────────────────────────────────────────

#[tokio::test]
async fn repo_grant_allows_doc_folder_and_blocks_outside_and_dotdot() {
    let env = Env::new().await;
    let doc = env.file(&env.root.join("reports/index.html"), "<html>report</html>");
    let own_asset = env.file(&env.root.join("reports/assets/app.css"), "body{}");
    let root_asset = env.file(&env.root.join("assets/root.css"), "html{}");
    let grant = PageGrant::repo("reports/index.html");
    let doc_path = doc.strip_prefix(&env.root).unwrap();
    let own_rel = own_asset.strip_prefix(&env.root).unwrap();
    let root_rel = root_asset.strip_prefix(&env.root).unwrap();

    let page = env
        .handle
        .open_page_file(&env.scope, &grant, doc_path.to_str().unwrap(), false)
        .await
        .unwrap();
    assert_eq!(page.mime, "text/html; charset=utf-8");
    assert_eq!(read_page(&page).await, "<html>report</html>");

    let asset = env
        .handle
        .open_page_file(&env.scope, &grant, own_rel.to_str().unwrap(), false)
        .await
        .unwrap();
    assert_eq!(asset.mime, "text/css; charset=utf-8");

    // A root-relative sibling outside the document's own folder is refused.
    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, root_rel.to_str().unwrap(), false)
            .await
            .unwrap_err(),
        PageReadError::Denied
    );
    // Allowing the whole project widens the grant to the root.
    assert!(env
        .handle
        .open_page_file(&env.scope, &grant, root_rel.to_str().unwrap(), true)
        .await
        .is_ok());
    // `..` is rejected before any filesystem call, even with allow_project.
    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, "reports/../assets/root.css", true,)
            .await
            .unwrap_err(),
        PageReadError::Denied
    );
}

#[tokio::test]
async fn repo_symlink_out_git_config_env_and_non_web_types_are_blocked() {
    let env = Env::new().await;
    let doc = env.file(&env.root.join("reports/index.html"), "doc");
    let secret = env.file(&env.out("secret.css"), "secret");
    std::fs::create_dir_all(env.root.join("reports/assets")).unwrap();
    symlink(&secret, env.root.join("reports/assets/link.css")).unwrap();
    let grant = PageGrant::repo("reports/index.html");

    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, "reports/assets/link.css", false)
            .await
            .unwrap_err(),
        PageReadError::Denied
    );

    // A report at the root would include `.git/config` and `.env` in its grant
    // folder; the dot-component and denylist gates must still refuse them.
    let _root_doc = env.file(&env.root.join("index.html"), "root");
    let _git = env.file(&env.root.join(".git/config"), "[core]");
    let _env = env.file(&env.root.join(".env"), "SECRET=1");
    let _rs = env.file(&env.root.join("reports/main.rs"), "fn main(){}");
    let _no_ext = env.file(&env.root.join("reports/LICENSE"), "MIT");
    let root_grant = PageGrant::repo("index.html");

    for rel in [".git/config", ".env", "reports/main.rs", "reports/LICENSE"] {
        assert_eq!(
            env.handle
                .open_page_file(&env.scope, &root_grant, rel, false)
                .await
                .unwrap_err(),
            PageReadError::Denied,
            "{rel} must be denied"
        );
    }
    assert!(doc.exists());
}

#[tokio::test]
async fn repo_50mb_hard_limit_and_wrong_scope() {
    let env = Env::new().await;
    let _doc = env.file(&env.root.join("reports/index.html"), "doc");
    let big = std::fs::File::create(env.root.join("reports/big.css")).unwrap();
    big.set_len(PAGE_FILE_MAX_BYTES + 1).unwrap();
    let grant = PageGrant::repo("reports/index.html");

    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, "reports/big.css", false)
            .await
            .unwrap_err(),
        PageReadError::TooLarge {
            size: PAGE_FILE_MAX_BYTES + 1
        }
    );

    // Unknown / wrong scope has no root to grant from.
    let other = ScopeKey::worktree("wt-other");
    assert_eq!(
        env.handle
            .open_page_file(&other, &grant, "reports/index.html", false)
            .await
            .unwrap_err(),
        PageReadError::Denied
    );
    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, "reports/missing.css", false)
            .await
            .unwrap_err(),
        PageReadError::NotFound
    );
}

// ── Artifact grant ───────────────────────────────────────────────────────

#[tokio::test]
async fn artifact_grant_allows_doc_and_recorded_assets_only() {
    let env = Env::new().await;
    let doc = env.file(&env.out("report.html"), "<html>ok</html>");
    let asset = env.file(&env.out("assets/app.css"), "body{}");
    let sibling = env.file(&env.out("sibling.html"), "not granted");
    let (_id, doc_path) = add_artifact(&env, &doc).await;
    assert_eq!(doc_path, s(&doc));

    let added = env
        .handle
        .add_assets("sess-a", &doc_path, vec![s(&asset)])
        .await
        .unwrap();
    assert_eq!(added.added, 1);
    assert_eq!(added.skipped_denied, 0);

    let grant = PageGrant::artifact(_id.clone());
    let page = env
        .handle
        .open_page_file(&env.scope, &grant, "report.html", false)
        .await
        .unwrap();
    assert_eq!(page.mime, "text/html; charset=utf-8");
    assert_eq!(read_page(&page).await, "<html>ok</html>");

    let asset_page = env
        .handle
        .open_page_file(&env.scope, &grant, "assets/app.css", false)
        .await
        .unwrap();
    assert_eq!(asset_page.mime, "text/css; charset=utf-8");
    assert_eq!(read_page(&asset_page).await, "body{}");

    // An unlisted sibling in the same folder is refused.
    assert_eq!(
        env.handle
            .open_page_file(&env.scope, &grant, "sibling.html", false)
            .await
            .unwrap_err(),
        PageReadError::Denied
    );
    assert!(sibling.exists());
}

#[tokio::test]
async fn artifact_grant_blocks_dot_dotdot_env_git_symlink_and_wrong_scope() {
    let env = Env::new().await;
    let doc = env.file(&env.out("report.html"), "doc");
    let _secret = env.file(&env.out("secret.html"), "secret");
    let _env_file = env.file(&env.out(".env"), "SECRET=1");
    let _git = env.file(&env.out(".git/config"), "[core]");
    let symlink_target = env.file(&env.root.join("outside-target.css"), "x");
    symlink(&symlink_target, env.out("link.css")).unwrap();
    let (id, _doc_path) = add_artifact(&env, &doc).await;
    let grant = PageGrant::artifact(id.clone());

    for rel in [
        "../secret.html",
        "assets/../secret.html",
        ".env",
        ".git/config",
        "link.css",
        "secret.html",
    ] {
        assert_eq!(
            env.handle
                .open_page_file(&env.scope, &grant, rel, false)
                .await
                .unwrap_err(),
            PageReadError::Denied,
            "{rel} must be denied"
        );
    }

    // Wrong scope: the row is not in wt-other.
    assert_eq!(
        env.handle
            .open_page_file(
                &ScopeKey::worktree("wt-other"),
                &grant,
                "report.html",
                false,
            )
            .await
            .unwrap_err(),
        PageReadError::Denied
    );
    assert_eq!(
        env.handle
            .open_page_file(
                &env.scope,
                &PageGrant::artifact("missing-id"),
                "report.html",
                false,
            )
            .await
            .unwrap_err(),
        PageReadError::NotFound
    );
}

#[tokio::test]
async fn add_assets_applies_rules_2_to_4_and_cap() {
    let env = Env::new().await;
    let doc = env.file(&env.out("report.html"), "doc");
    let (_id, doc_path) = add_artifact(&env, &doc).await;
    let good = env.file(&env.out("assets/app.css"), "ok");
    let dot_env = env.file(&env.out(".env"), "secret");
    let git_config = env.file(&env.out(".git/config"), "[core]");
    let source = env.file(&env.out("assets/main.rs"), "fn main(){}");
    let no_ext = env.file(&env.out("assets/LICENSE"), "MIT");
    let outside_parent = env.file(&env.root.join("app.css"), "outside");

    let resp = env
        .handle
        .add_assets(
            "sess-a",
            &doc_path,
            vec![
                s(&good),
                s(&dot_env),
                s(&git_config),
                s(&source),
                s(&no_ext),
                s(&outside_parent),
                "relative/ignored.css".into(),
            ],
        )
        .await
        .unwrap();
    assert_eq!(resp.added, 1);
    assert_eq!(resp.skipped_denied, 6);

    let assets = env.store.list_artifact_assets(&_id).await.unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(assets[0].path, s(&good));

    // Unknown token / archived session / over-cap list.
    assert_eq!(
        env.handle
            .add_assets("nobody", &doc_path, vec![s(&good)])
            .await
            .unwrap_err(),
        AddError::UnknownSession
    );
    assert_eq!(
        env.handle
            .add_assets("sess-archived", &doc_path, vec![s(&good)])
            .await
            .unwrap_err(),
        AddError::SessionArchived
    );
    let too_many: Vec<String> = (0..1001).map(|i| format!("/tmp/{i}.css")).collect();
    assert!(matches!(
        env.handle
            .add_assets("sess-a", &doc_path, too_many)
            .await
            .unwrap_err(),
        AddError::InvalidRequest(_)
    ));
    assert_eq!(
        env.handle
            .add_assets("sess-a", "/tmp/not-our-artifact.css", vec![s(&good)])
            .await
            .unwrap_err(),
        AddError::ArtifactNotFound
    );
}

#[tokio::test]
async fn merge_rekeys_recorded_assets_before_deleting_source_artifact() {
    let env = Env::new().await;
    let old = env.file(&env.out("old.html"), "same-content");
    let (old_id, _) = add_artifact(&env, &old).await;

    // Delete the old file and write identical content at a new path.
    std::fs::remove_file(&old).unwrap();
    let new = env.file(&env.out("new.html"), "same-content");
    let (new_id, new_path) = add_artifact(&env, &new).await;
    assert_ne!(old_id, new_id);
    let asset = env.file(&env.out("assets/app.css"), "css");
    env.handle
        .add_assets("sess-a", &new_path, vec![s(&asset)])
        .await
        .unwrap();
    assert_eq!(
        env.store.list_artifact_assets(&new_id).await.unwrap().len(),
        1
    );

    // Listing revalidates and folds the move into the old row.
    let list = env.handle.list(&env.scope).await.unwrap();
    assert_eq!(list.items.len(), 1);
    assert_eq!(list.items[0].id, old_id);
    assert_eq!(
        env.store.list_artifact_assets(&new_id).await.unwrap().len(),
        0
    );
    let assets = env.store.list_artifact_assets(&old_id).await.unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(assets[0].path, s(&asset));

    // The re-keyed asset is still readable through the old row's grant.
    let page = env
        .handle
        .open_page_file(
            &env.scope,
            &PageGrant::artifact(old_id),
            "assets/app.css",
            false,
        )
        .await
        .unwrap();
    assert_eq!(read_page(&page).await, "css");
    assert!(Path::new(&assets[0].path).exists());
}
