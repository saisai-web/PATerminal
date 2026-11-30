export default async function (ctx) {
const { browser, check, MOD, BASE_URL } = ctx;

// ============================================================
// 絞り込み中のグループ作成（期間・状態・グループチップの最中に作ったグループが消えない）
// ============================================================

const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message));
await page.addInitScript(() => {
  const today = Date.now();
  const yesterday = today - 86_400_000;
  const leaf = (title) => ({ kind: "leaf", title });
  window.__mockSessionLoad = JSON.stringify({
    version: 4,
    activeId: "ng-a",
    settings: { language: "ja" },
    groups: [
      { id: "ng-old", name: "Old" },
      { id: "ng-now", name: "Now" },
    ],
    workspaces: [
      { id: "ng-a", name: "Alpha", lastInputAt: today, shellKind: "default", broadcast: false,
        root: leaf("a") },
      // Beta / Epsilon は昨日打鍵しただけで、今日の一覧には出ない
      { id: "ng-b", name: "Beta", lastInputAt: yesterday, shellKind: "default", broadcast: false,
        root: leaf("b") },
      { id: "ng-e", name: "Epsilon", lastInputAt: yesterday, shellKind: "default",
        broadcast: false, root: leaf("e") },
      { id: "ng-c", name: "Gamma", lastInputAt: yesterday, group: "ng-old", shellKind: "default",
        broadcast: false, root: leaf("c") },
      { id: "ng-d", name: "Delta", lastInputAt: today, group: "ng-now", shellKind: "default",
        broadcast: false, root: leaf("d") },
    ],
  });
});
await page.goto(BASE_URL);
await page.waitForSelector(".pane", { timeout: 10000 });
await page.waitForTimeout(300);

const period = page.locator("#ws-period-filter");
const setPeriod = async (value) => {
  await period.selectOption(value);
  await page.waitForTimeout(30);
};
const statusButton = (filter) => page.locator(`#ws-status-filter [data-status-filter="${filter}"]`);
const setStatus = async (filter) => {
  await statusButton(filter).click();
  await page.waitForTimeout(30);
};
const visibleNames = async () =>
  JSON.stringify(await page.locator(".ws-item:visible .ws-name").allTextContents());
const visibleGroups = async () =>
  JSON.stringify(await page.locator(".ws-group:visible .ws-group-name").allTextContents());
const names = (...list) => JSON.stringify(list);
const groupHead = (name) => page.locator(".ws-group", { hasText: name });
const pickCreateGroup = async () => {
  await page.waitForSelector("#ctx-menu", { timeout: 3000 });
  await page.locator("#ctx-menu > button", { hasText: "グループを作成" }).click();
  await page.waitForTimeout(30);
};
/** Whole 行の + から、トップレベルの先頭へグループを作る。 */
const createTopGroup = async () => {
  await page.locator(".ws-whole-head .ws-group-create").click();
  await pickCreateGroup();
};

// ---- 期間「今日」----
await setPeriod("0");
check("today hides a group without a session typed into today",
  (await visibleGroups()) === names("Now") && (await visibleNames()) === names("Alpha", "Delta"));

await createTopGroup();
check("a group created under the today filter is shown right away",
  (await visibleGroups()) === names("Group 1", "Now"));
check("creating a group does not bring back groups the filter hides",
  (await groupHead("Old").count()) === 0 && (await visibleNames()) === names("Alpha", "Delta"));

// 再描画（セッション切替・その日最初の打鍵での追従）でも消えない。
await page.locator('.ws-item[data-ws-id="ng-d"] .ws-head').click();
await page.waitForTimeout(50);
check("the new group survives a sidebar re-render",
  (await visibleGroups()) === names("Group 1", "Now"));

// 見出しの + から作る子グループも同じ。
await groupHead("Group 1").locator(".ws-group-create").click();
await pickCreateGroup();
check("a child group created under the today filter is shown too",
  (await visibleGroups()) === names("Group 1", "Group 2", "Now"));

// 検索は従来どおり名前の一致で決まる（絞り込みなしのときと同じ）。
await page.locator("#ws-search").fill("zzz");
await page.waitForTimeout(30);
check("text search still hides a new group that does not match", (await visibleGroups()) === names());
await page.locator("#ws-search").fill("group 2");
await page.waitForTimeout(30);
check("text search finds the new group by name",
  (await visibleGroups()) === names("Group 1", "Group 2"));
await page.locator("#ws-search").fill("");
await page.waitForTimeout(30);

// 期間を選び直したら、空のままのグループは他の空グループと同じ扱いへ戻る。
await setPeriod("3");
check("choosing another period puts new groups back under the filter",
  (await visibleGroups()) === names("Old", "Now"));
await setPeriod("");
check("any time shows every group again",
  (await visibleGroups()) === names("Group 1", "Group 2", "Old", "Now"));

// ---- 今日打鍵していないセッションだけを包む ----
// 絞り込む前に選んだセッションは、一覧から外れても一括操作バーの対象に残る。
// 素クリックで選択を Beta だけにしてから Epsilon を足す（開くだけでは打鍵扱いにならない）。
await page.locator('.ws-item[data-ws-id="ng-b"] .ws-head').click();
await page.locator('.ws-item[data-ws-id="ng-e"] .ws-head').click({ modifiers: [MOD] });
await setPeriod("0");
check("the selection outlives the filter that hides it",
  await page.locator("#ws-selection").isVisible() &&
    (await visibleNames()) === names("Alpha", "Delta"));
await page.locator("#ws-selection-group").click();
await page.waitForTimeout(30);
check("a group wrapping only sessions not typed into today keeps its header",
  (await visibleGroups()) === names("Group 3", "Now") &&
    (await groupHead("Group 3").locator(".ws-group-count").textContent()) === "2");
check("the wrapped sessions themselves stay filtered out",
  (await visibleNames()) === names("Alpha", "Delta"));
await page.locator("#ws-selection-clear").click();
await setPeriod("");

// ---- 状態タブ ----
await setStatus("waiting");
check("a status tab without a match shows no group", (await visibleGroups()) === names());
await createTopGroup();
check("a group created under a status tab is shown right away",
  (await visibleGroups()) === names("Group 4"));
await setStatus("all");
await setStatus("waiting");
check("choosing another status tab puts the new group back under the filter",
  (await visibleGroups()) === names());

// アーカイブ画面で作ったグループも、その場では見える。
await setStatus("archived");
await createTopGroup();
check("a group created in the archive view is shown right away",
  (await visibleGroups()) === names("Group 5"));
await setStatus("all");

// ---- グループチップ ----
const chip = (id) => page.locator(`.ws-group-filter-chip[data-group-filter="${id}"]`);
const panelToggle = page.locator(".ws-group-filter-toggle");
await panelToggle.click();
await chip("ng-old").click();
await page.waitForTimeout(30);
check("the group chip alone shows the selected group",
  (await visibleGroups()) === names("Old") && (await visibleNames()) === names("Gamma"));

await setPeriod("0");
check("a selected group keeps its header when the period leaves it empty",
  (await visibleGroups()) === names("Old") && (await visibleNames()) === names());
await setPeriod("");
await setStatus("running");
check("a selected group keeps its header when the status tab leaves it empty",
  (await visibleGroups()) === names("Old") && (await visibleNames()) === names());
await setStatus("all");

await createTopGroup();
check("a top-level group created while filtering by group joins the selection",
  (await visibleGroups()) === names("Group 6", "Old") &&
    (await page.locator('.ws-group-filter-chip[aria-pressed="true"]').allTextContents()).join() ===
      "Group 6,Old" &&
    (await page.locator(".ws-group-filter-count").textContent()) === "2");
// 自分でチップを外せば、通常どおり一覧から外れる。
await page.locator(".ws-group-filter-chip", { hasText: "Group 6" }).click();
await page.waitForTimeout(30);
check("deselecting the new group's chip hides it again", (await visibleGroups()) === names("Old"));

// 絞り込みなしで作ったグループは選択へ加えない（チップは勝手に ON にならない）。
await chip("ng-old").click();
await page.waitForTimeout(30);
await createTopGroup();
check("creating a group without a group filter selects no chip",
  (await page.locator('.ws-group-filter-chip[aria-pressed="true"]').count()) === 0 &&
    (await panelToggle.getAttribute("data-active")) === "false" &&
    (await groupHead("Group 7").count()) === 1);

await page.close();
}
