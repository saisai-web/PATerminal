//! エクスプローラーとファイルビューアのファイル操作。
//!
//! - ここ（`mod`）… ディレクトリ一覧・フォルダ作成・ゴミ箱への削除・DnD 移動
//! - `import`     … Files パネルの選択からファイル / フォルダをコピー
//! - `search`     … 配下を含む名前検索（上限つきの幅優先）
//! - `file`       … ファイルビューアの読み込み / 上書き保存
//!
//! 一覧はエントリ名・種別・追加 / 変更の時刻しか返さない（意図的な制約。巨大ディレクトリでも軽く保つ）。

pub(crate) mod file;
pub(crate) mod import;
pub(crate) mod search;

use std::cmp::Ordering;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 一覧取得ではエントリ名・種別・時刻以外を読まず、巨大ディレクトリでも軽く保つ。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FsEntry {
    pub(crate) name: String,
    pub(crate) is_dir: bool,
    /// 最後に追加 / 変更された時刻（UNIX エポックからのミリ秒。`changed_ms` 参照）。
    /// 読むのは fs_list だけで、配下検索では stat を省いて 0 のままにする
    pub(crate) changed_ms: u64,
    /// シンボリックリンクか（配下検索で降りない判断に使う。フロントへは送らない）
    #[serde(skip)]
    pub(crate) is_link: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FsListing {
    entries: Vec<FsEntry>,
    truncated: bool,
}

/// フォルダーブラウザーの並び順。
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FsSort {
    /// フォルダが先・名前順
    Name,
    /// 追加 / 変更の時刻順（フォルダとファイルを分けない）
    Changed,
}

/// 巨大ディレクトリ（node_modules 等）でフロントが固まらないよう打ち切る上限
const FS_LIST_MAX: usize = 500;

/// エントリが最後に追加 / 変更された時刻。変更日時だけでは「このフォルダーへ入ってきた」ことが
/// 分からない（コピー・クローン・`mv`・展開は元の変更日時と作成日時を保つ）ので、取れる時刻の
/// うち最も新しいものを採る。macOS / Linux は ctime、Windows はコピーで「今」になる作成日時が
/// その役を担う。
fn changed_ms(meta: &fs::Metadata) -> u64 {
    let ms = |time: std::io::Result<SystemTime>| {
        time.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64)
    };
    ms(meta.modified())
        .max(ms(meta.created()))
        .max(inode_changed_ms(meta))
}

/// ctime（inode の変更時刻）。内容の変更だけでなく、作成・改名・移動・クローンでも「今」になる。
#[cfg(unix)]
fn inode_changed_ms(meta: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    u64::try_from(meta.ctime()).unwrap_or(0) * 1000
        + u64::try_from(meta.ctime_nsec()).unwrap_or(0) / 1_000_000
}

/// Windows の std は ChangeTime を返さないので、作成日時と変更日時だけで決める。
#[cfg(not(unix))]
fn inode_changed_ms(_meta: &fs::Metadata) -> u64 {
    0
}

/// 1ディレクトリのエントリを並べずに読む。`with_times` のときだけエントリごとに stat して
/// 時刻を埋める（配下検索は何万件も読むので省く）。
fn read_dir_entries(path: &str, with_times: bool) -> std::io::Result<Vec<FsEntry>> {
    let mut entries: Vec<FsEntry> = Vec::new();
    for ent in fs::read_dir(path)? {
        let Ok(ent) = ent else { continue };
        let name = ent.file_name().to_string_lossy().into_owned();
        let (is_dir, is_link) = match ent.file_type() {
            // ディレクトリへのシンボリックリンクは下れるように dir 扱いにする
            Ok(ft) if ft.is_symlink() => (
                fs::metadata(ent.path())
                    .map(|m| m.is_dir())
                    .unwrap_or(false),
                true,
            ),
            Ok(ft) => (ft.is_dir(), false),
            Err(_) => (false, false),
        };
        // リンクは辿らず、リンク自身の時刻を見る（置いた時刻が「追加」になる）
        let changed_ms = if with_times {
            ent.metadata().map(|m| changed_ms(&m)).unwrap_or(0)
        } else {
            0
        };
        entries.push(FsEntry {
            name,
            is_dir,
            changed_ms,
            is_link,
        });
    }
    Ok(entries)
}

/// 名前順はフォルダを先にまとめ、その中で名前を昇順 / 降順にする。時刻順はフォルダと
/// ファイルを分けず（新しく入ったファイルがフォルダの下に埋もれないように）、同時刻は名前順。
fn sort_entries(entries: &mut [FsEntry], sort: FsSort, descending: bool) {
    entries.sort_by(|a, b| {
        let by_name = || a.name.to_lowercase().cmp(&b.name.to_lowercase());
        // 昇順の比較結果を、降順のときだけ裏返す
        let directed = |o: Ordering| if descending { o.reverse() } else { o };
        match sort {
            FsSort::Name => b.is_dir.cmp(&a.is_dir).then_with(|| directed(by_name())),
            FsSort::Changed => directed(a.changed_ms.cmp(&b.changed_ms)).then_with(by_name),
        }
    });
}

/// 1ディレクトリを「フォルダが先・名前順」で読む。配下検索（fs_search）用で、時刻は読まない。
pub(crate) fn read_sorted_dir(path: &str) -> std::io::Result<Vec<FsEntry>> {
    let mut entries = read_dir_entries(path, false)?;
    sort_entries(&mut entries, FsSort::Name, false);
    Ok(entries)
}

/// fs_list の本体（同期）。打ち切りは並べた後に行い、どの並び順でも先頭側の
/// FS_LIST_MAX 件が残るようにする（新しい順なら最も新しい 500 件）。
fn list_dir(path: &str, sort: FsSort, descending: bool) -> std::io::Result<FsListing> {
    let mut entries = read_dir_entries(path, true)?;
    sort_entries(&mut entries, sort, descending);
    let truncated = entries.len() > FS_LIST_MAX;
    entries.truncate(FS_LIST_MAX);
    Ok(FsListing { entries, truncated })
}

#[tauri::command]
pub(crate) async fn fs_list(
    path: String,
    sort: FsSort,
    descending: bool,
) -> Result<FsListing, String> {
    // エントリごとの stat を伴う同期処理なので非同期ランタイムのワーカーを塞がない
    tauri::async_runtime::spawn_blocking(move || {
        list_dir(&path, sort, descending).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// パスが読み取り可能なディレクトリかだけを確認する。内容の列挙はしないので、
/// 新規セッションの作成先検証など巨大なディレクトリにも使える。
#[tauri::command]
pub(crate) async fn fs_is_dir(path: String) -> Result<(), String> {
    let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        Ok(())
    } else {
        Err("path is not a directory".to_string())
    }
}

/// エクスプローラーの「新しいフォルダ」。親を暗黙作成しないことで入力ミスを局所化する。
#[tauri::command]
pub(crate) async fn fs_create_dir(path: String) -> Result<(), String> {
    fs::create_dir(&path).map_err(|e| e.to_string())
}

/// エクスプローラーの削除。恒久削除ではなく OS のゴミ箱へ移す（Finder と同じ・復元可能）。
/// ファイル操作に確認ダイアログを挟まない方針なので、必ず復元できる経路だけを持つ。
#[tauri::command]
pub(crate) async fn fs_trash(path: String) -> Result<(), String> {
    // ゴミ箱への移動は OS の API 呼び出しでブロックしうるので executor から外す
    tauri::async_runtime::spawn_blocking(move || trash::delete(&path).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// DnD 移動の移動先パスを組み立てる。パスはフロントが "/" 区切りへ正規化した絶対パスで
/// 渡してくる前提。字句的に分かる事故（ルートの移動・自分自身/自分の配下への移動）は
/// ファイルシステムに触る前にここで弾く。
fn move_destination(src: &str, dest_dir: &str) -> Result<String, String> {
    let src_norm = src.trim_end_matches('/');
    let name = src_norm.rsplit('/').next().unwrap_or("");
    if name.is_empty() || name.ends_with(':') {
        // "/" や "C:/"（ドライブルート）は動かせない
        return Err("invalid source path".to_string());
    }
    let dest_trim = dest_dir.trim_end_matches('/');
    if dest_trim == src_norm || dest_trim.starts_with(&format!("{src_norm}/")) {
        return Err("cannot move a folder into itself".to_string());
    }
    Ok(format!("{dest_trim}/{name}"))
}

/// fs_move の本体（同期）。テストから直接呼ぶ。
fn move_entry(src: &str, dest_dir: &str) -> Result<String, String> {
    let dest = move_destination(src, dest_dir)?;
    // rename は空ディレクトリ等を静かに置き換えることがあるので、上書きは先に拒否する
    if fs::symlink_metadata(&dest).is_ok() {
        return Err(format!("already exists: {dest}"));
    }
    fs::rename(src, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// エクスプローラーのドラッグ&ドロップ移動。移動先フォルダの中へ同名で rename する。
/// 同一ボリューム内のみ（クロスデバイスは OS のエラーをそのまま表示する）。
#[tauri::command]
pub(crate) async fn fs_move(src: String, dest_dir: String) -> Result<String, String> {
    move_entry(&src, &dest_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempRepo;
    use std::path::Path;
    use std::time::Duration;

    fn names(listing: &FsListing) -> Vec<&str> {
        listing.entries.iter().map(|e| e.name.as_str()).collect()
    }

    /// 変更日時を `secs` 秒だけ未来へずらす。ctime と作成日時は巻き戻せないので、
    /// 「他より新しい」エントリは作成直後の時刻（= 今）より先へ置いて作る。
    fn touch_later(path: &Path, secs: u64) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(secs))
            .unwrap();
    }

    #[test]
    fn list_dir_orders_by_latest_change_without_grouping_folders() {
        let tmp = TempRepo::new();
        let root = tmp.0.to_str().unwrap();
        fs::create_dir(tmp.0.join("sub")).unwrap();
        fs::write(tmp.0.join("a-old.txt"), "").unwrap();
        fs::write(tmp.0.join("m-mid.txt"), "").unwrap();
        fs::write(tmp.0.join("z-new.txt"), "").unwrap();
        touch_later(&tmp.0.join("m-mid.txt"), 60);
        touch_later(&tmp.0.join("z-new.txt"), 120);

        // 新しい順: フォルダより新しいファイルが上に来る
        let newest = list_dir(root, FsSort::Changed, true).unwrap();
        assert_eq!(names(&newest)[..2], ["z-new.txt", "m-mid.txt"]);
        assert!(newest.entries[0].changed_ms > newest.entries[1].changed_ms);
        let oldest = list_dir(root, FsSort::Changed, false).unwrap();
        assert_eq!(names(&oldest)[2..], ["m-mid.txt", "z-new.txt"]);

        // 名前順はフォルダが先のまま、名前だけが昇順 / 降順になる
        let by_name = list_dir(root, FsSort::Name, false).unwrap();
        assert_eq!(
            names(&by_name),
            ["sub", "a-old.txt", "m-mid.txt", "z-new.txt"]
        );
        let by_name_desc = list_dir(root, FsSort::Name, true).unwrap();
        assert_eq!(
            names(&by_name_desc),
            ["sub", "z-new.txt", "m-mid.txt", "a-old.txt"]
        );
    }

    #[test]
    fn list_dir_truncates_after_sorting() {
        let tmp = TempRepo::new();
        let root = tmp.0.to_str().unwrap();
        for i in 0..FS_LIST_MAX + 2 {
            fs::write(tmp.0.join(format!("file-{i:04}.txt")), "").unwrap();
        }
        fs::write(tmp.0.join("zz-newest.txt"), "").unwrap();
        touch_later(&tmp.0.join("zz-newest.txt"), 60);

        // 名前では最後のエントリも、新しい順なら打ち切りの前に先頭へ来る
        let newest = list_dir(root, FsSort::Changed, true).unwrap();
        assert!(newest.truncated);
        assert_eq!(newest.entries.len(), FS_LIST_MAX);
        assert_eq!(newest.entries[0].name, "zz-newest.txt");

        let by_name = list_dir(root, FsSort::Name, false).unwrap();
        assert!(by_name.truncated);
        assert!(!names(&by_name).contains(&"zz-newest.txt"));
        assert_eq!(by_name.entries[0].name, "file-0000.txt");
    }

    #[test]
    fn an_entry_added_with_an_old_modified_time_still_counts_as_new() {
        let tmp = TempRepo::new();
        let file = tmp.0.join("copied.txt");
        fs::write(&file, "").unwrap();
        // コピー / 展開 / mv は元の（古い）変更日時を保つ
        let old = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(old)
            .unwrap();

        let listing = list_dir(tmp.0.to_str().unwrap(), FsSort::Changed, true).unwrap();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let changed = listing.entries[0].changed_ms;
        assert!(
            now.saturating_sub(changed) < 60_000,
            "changed={changed} now={now}"
        );
    }

    #[test]
    fn sort_names_match_the_ones_the_frontend_sends() {
        // path-bar.ts の SortKey（"changed" | "name"）と揃える
        assert_eq!(
            serde_json::from_str::<FsSort>("\"changed\"").unwrap(),
            FsSort::Changed
        );
        assert_eq!(
            serde_json::from_str::<FsSort>("\"name\"").unwrap(),
            FsSort::Name
        );
    }

    #[test]
    fn read_sorted_dir_skips_the_per_entry_stat() {
        let tmp = TempRepo::new();
        fs::write(tmp.0.join("b.txt"), "").unwrap();
        fs::create_dir(tmp.0.join("a")).unwrap();
        let entries = read_sorted_dir(tmp.0.to_str().unwrap()).unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["a", "b.txt"]
        );
        assert!(entries.iter().all(|e| e.changed_ms == 0));
    }

    #[test]
    fn move_destination_joins_basename() {
        assert_eq!(
            move_destination("/a/b/file.txt", "/a/c").unwrap(),
            "/a/c/file.txt"
        );
        assert_eq!(move_destination("/a/b", "/").unwrap(), "/b");
        assert_eq!(move_destination("C:/Users/x/doc", "C:/").unwrap(), "C:/doc");
    }

    #[test]
    fn move_destination_rejects_into_itself() {
        assert!(move_destination("/a/b", "/a/b").is_err());
        assert!(move_destination("/a/b", "/a/b/c").is_err());
        // 名前が前方一致するだけの隣のフォルダは弾かない
        assert!(move_destination("/a/b", "/a/bc").is_ok());
    }

    #[test]
    fn move_destination_rejects_roots() {
        assert!(move_destination("/", "/tmp").is_err());
        assert!(move_destination("C:/", "C:/tmp").is_err());
    }

    #[test]
    fn move_entry_renames_into_directory() {
        let tmp = TempRepo::new();
        let root = tmp.0.to_string_lossy().replace('\\', "/");
        fs::write(tmp.0.join("a.txt"), "hello").unwrap();
        fs::create_dir(tmp.0.join("sub")).unwrap();
        let dest = move_entry(&format!("{root}/a.txt"), &format!("{root}/sub")).unwrap();
        assert_eq!(dest, format!("{root}/sub/a.txt"));
        assert!(!tmp.0.join("a.txt").exists());
        assert_eq!(fs::read_to_string(tmp.0.join("sub/a.txt")).unwrap(), "hello");
    }

    #[test]
    fn move_entry_refuses_overwrite() {
        let tmp = TempRepo::new();
        let root = tmp.0.to_string_lossy().replace('\\', "/");
        fs::write(tmp.0.join("a.txt"), "src").unwrap();
        fs::create_dir(tmp.0.join("sub")).unwrap();
        fs::write(tmp.0.join("sub/a.txt"), "existing").unwrap();
        let err = move_entry(&format!("{root}/a.txt"), &format!("{root}/sub")).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        // どちらのファイルも無傷のまま
        assert_eq!(fs::read_to_string(tmp.0.join("a.txt")).unwrap(), "src");
        assert_eq!(fs::read_to_string(tmp.0.join("sub/a.txt")).unwrap(), "existing");
    }
}
