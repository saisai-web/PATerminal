// 全ペインの下部に出すパスバーと、アプリ内フォルダーブラウザー
export default async function ({ browser, check, BASE_URL }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  await page.goto(BASE_URL);
  await page.waitForSelector(".pane .xterm-helper-textarea");
  await page.waitForFunction(() => window.__ptySpawns.length > 0);
  const setAgent = (kind) => page.evaluate((kind) => {
    window.__mockPtyAgents = { [window.__ptySpawns[0].id]: kind };
  }, kind);
  const sweep = () => page.evaluate(async () => {
    const { panes } = await import("/src/workspace/state.ts");
    const { agentForDirectoryChange } = await import("/src/features/agents/watch.ts");
    await agentForDirectoryChange([...panes.values()][0]);
  });

  await page.waitForSelector(".pane-pathbar");
  const bar = await page.evaluate(() => {
    const el = document.querySelector(".pane-pathbar");
    const xterm = el.parentElement.querySelector(".xterm").getBoundingClientRect();
    return {
      badgeHidden: el.querySelector(".pane-pathbar-agent").hidden,
      leaf: el.querySelector(".pane-pathbar-leaf").textContent,
      cwd: el.dataset.cwd,
      last: el.parentElement.lastElementChild === el,
      fits: xterm.bottom <= el.getBoundingClientRect().top + 0.5,
    };
  });
  check("path bar: a plain shell pane shows its folder at the bottom without an agent label",
    bar.badgeHidden && bar.cwd === "/home/user" && bar.leaf === "~" && bar.last, JSON.stringify(bar));
  check("path bar: the terminal is fitted above the bar", bar.fits, JSON.stringify(bar));

  // シェルの cd（OSC 7）にすぐ追従する
  await page.evaluate(() => window.__ptyPushAll("\x1b]7;file://host/home/user/proj\x07"));
  await page.waitForFunction(() => document.querySelector(".pane-pathbar-leaf")?.textContent === "proj");
  check("path bar: follows the shell's cd immediately", true);

  // シェルでは「ここへ移動」がそのまま cd になる
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "src" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "src");
  await page.locator(".pathbar-action.is-primary").click();
  await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data === "cd '/home/user/proj/src'\r"));
  check("shell: Move here cds the terminal without a dialog",
    (await page.locator("#move-directory-panel").count()) === 0 && (await page.locator(".pathbar-pop").count()) === 0);
  await page.evaluate(() => window.__ptyPushAll("\x1b]7;file://host/home/user\x07"));
  await page.waitForFunction(() => document.querySelector(".pane-pathbar-leaf")?.textContent === "~");

  // ポップオーバーの「ルート」: 一覧の表示先を既定のルート（ホーム）へ切り替えるだけで、
  // ターミナルは動かさない（移動は「ここへ移動」だけ）。コピーの左隣
  await page.evaluate(() => window.__ptyPushAll("\x1b]7;file://host/tmp\x07"));
  await page.waitForFunction(() => document.querySelector(".pane-pathbar-leaf")?.textContent === "tmp");
  const writesBeforeRoot = await page.evaluate(() => window.__ptyWrites.length);
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-pop");
  const rootBtn = page.locator(".pathbar-action", { hasText: "ルート" });
  check("root: sits left of copy and is enabled away from the default root",
    !(await rootBtn.isDisabled()) &&
    await page.evaluate(() => {
      const labels = [...document.querySelectorAll(".pathbar-action span")].map((el) => el.textContent);
      return labels.indexOf("ルート") === labels.indexOf("コピー") - 1;
    }));
  await rootBtn.click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "~");
  check("root: only switches the listing to the default root without moving the terminal",
    (await page.locator(".pathbar-pop").count()) === 1 && await rootBtn.isDisabled() &&
    await page.evaluate((n) => window.__ptyWrites.length === n, writesBeforeRoot));
  await page.locator(".pathbar-action.is-primary").click();
  await page.waitForFunction(() => window.__ptyWrites.some((w) => w.data === "cd '/home/user'\r"));
  check("root: Move here then moves the terminal to the root", true);
  await page.evaluate(() => window.__ptyPushAll("\x1b]7;file://host/home/user\x07"));

  // OSC 7 を吐かないシェル: pty_cwd のポーリングでバーとサイドバーが追従する
  await page.evaluate(() => { window.__mockPtyCwd = "/home/user/proj/src"; });
  await page.waitForFunction(() =>
    document.querySelector(".pane-pathbar-leaf")?.textContent === "src" &&
    document.querySelector(".ws-sub")?.title === "/home/user/proj/src", null, { timeout: 12000 });
  check("poll: a cd without OSC 7 updates the path bar and the sidebar", true);
  await page.evaluate(() => { window.__mockPtyCwd = "/home/user"; });
  await page.waitForFunction(() => document.querySelector(".ws-sub")?.title === "/home/user", null, { timeout: 12000 });
  await page.evaluate(() => { window.__mockPtyCwd = null; });
  const cdWrites = await page.evaluate(() => window.__ptyWrites.filter((w) => /^cd /.test(w.data)).length);

  await setAgent("claude");
  await sweep();
  await page.waitForFunction(() => document.querySelector(".pane-pathbar-agent")?.textContent === "claude");
  check("path bar: labels a detected agent", !(await page.locator(".pane-pathbar-agent").isHidden()));

  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  const listed = await page.$$eval(".pathbar-row .pathbar-row-name", (els) => els.map((el) => el.textContent));
  check("browser: lists the most recently added or changed first, folders and files together, and hides dotfiles",
    JSON.stringify(listed) === JSON.stringify(["proj", "readme.md", "big"]), JSON.stringify(listed));
  check("browser: the filter has focus", await page.evaluate(() =>
    document.activeElement === document.querySelector(".pathbar-filter input")));
  check("browser: cannot move to the folder the terminal is already in",
    await page.locator(".pathbar-action.is-primary").isDisabled());

  await page.keyboard.type(".");
  const hidden = await page.$$eval(".pathbar-row .pathbar-row-name", (els) => els.map((el) => el.textContent));
  check("browser: typing . reveals dotfiles", hidden.includes(".config") && hidden.includes(".hidden-file"), JSON.stringify(hidden));
  await page.locator(".pathbar-filter input").fill("pro");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  const inProj = await page.$$eval(".pathbar-row .pathbar-row-name", (els) => els.map((el) => el.textContent));
  check("browser: Enter opens the filtered folder", JSON.stringify(inProj) === JSON.stringify(["main.ts", "src"]), JSON.stringify(inProj));
  await page.keyboard.press("Backspace");
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "~");
  check("browser: Backspace on an empty filter goes up", true);
  check("browser: opening from the path bar shows no new-session guidance",
    (await page.locator(".pathbar-intro").count()) === 0);
  check("browser: offers root, copy, favorites, Finder, new session and move actions",
    JSON.stringify(await page.$$eval(".pathbar-action span", (els) => els.map((el) => el.textContent))) ===
      JSON.stringify(["ルート", "コピー", "お気に入り", "Finderを開く", "新規セッション", "ここへ移動"]));
  await page.keyboard.press("Escape");

  // 並び順: 既定は追加・変更の新しい順。見出しを押すとその列で並べ替え、同じ列をもう一度押すと
  // 昇順 / 降順が入れ替わる。選んだ並び順は次回も残る
  const rowNames = () => page.$$eval(".pathbar-row .pathbar-row-name", (els) => els.map((el) => el.textContent));
  const sortState = () => page.$$eval(".pathbar-sort-btn", (els) =>
    els.map((b) => [b.textContent, b.getAttribute("aria-pressed"), b.title]));
  const listCalls = () => page.evaluate(() => window.__fsListCalls.length);
  const lastListCall = () => page.evaluate(() => window.__fsListCalls.at(-1));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  check("sort: the list header starts on Updated, newest first",
    same(await sortState(), [["名前", "false", "名前"], ["更新日時", "true", "更新日時: 新しい順"]]) &&
    same(await lastListCall(), { path: "/home/user", sort: "changed", descending: true }),
    JSON.stringify([await sortState(), await lastListCall()]));
  const shownTime = await page.evaluate(() => {
    const el = document.querySelector(".pathbar-row .pathbar-row-time");
    return { text: el.textContent, title: el.title, beforeCopy: el.nextElementSibling.classList.contains("pathbar-row-copy") };
  });
  check("sort: each row shows when it was last added or changed, with the full date in its tooltip",
    /\d{2}:\d{2}/.test(shownTime.text) && /\d{4}/.test(shownTime.title) && shownTime.title !== shownTime.text && shownTime.beforeCopy,
    JSON.stringify(shownTime));
  const callsBeforeSort = await listCalls();
  await page.locator(".pathbar-sort-btn.is-changed").click();
  check("sort: pressing Updated again lists the oldest first",
    same(await rowNames(), ["big", "readme.md", "proj"]) && (await sortState())[1][2] === "更新日時: 古い順",
    JSON.stringify([await rowNames(), await sortState()]));
  await page.locator(".pathbar-sort-btn.is-name").click();
  check("sort: Name lists folders first, then names in ascending order",
    same(await rowNames(), ["big", "proj", "readme.md"]) &&
    same(await sortState(), [["名前", "true", "名前: 昇順"], ["更新日時", "false", "更新日時"]]),
    JSON.stringify([await rowNames(), await sortState()]));
  await page.locator(".pathbar-sort-btn.is-name").click();
  check("sort: pressing Name again lists names in descending order, still folders first",
    same(await rowNames(), ["proj", "big", "readme.md"]) && (await sortState())[0][2] === "名前: 降順",
    JSON.stringify([await rowNames(), await sortState()]));
  check("sort: re-sorting a complete listing does not read the folder again and keeps the filter focused",
    (await listCalls()) === callsBeforeSort &&
    await page.evaluate(() => document.activeElement === document.querySelector(".pathbar-filter input")));
  await page.keyboard.press("Escape");
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  check("sort: the chosen order is remembered for the next open",
    same(await rowNames(), ["proj", "big", "readme.md"]) &&
    same(await lastListCall(), { path: "/home/user", sort: "name", descending: true }),
    JSON.stringify([await rowNames(), await lastListCall()]));
  // 500 件で打ち切られるフォルダー: 並べた後に打ち切るので、新しい順なら最も新しい 500 件が残る。
  // 並び順を変えると残る 500 件が変わるので読み直す
  await page.locator(".pathbar-sort-btn.is-changed").click();
  await page.locator(".pathbar-row", { hasText: "big" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".pathbar-row").length === 500);
  const bigNewest = await rowNames();
  check("sort: a truncated folder keeps its newest entries when listed newest first",
    bigNewest[0] === "file-0599.txt" && bigNewest.at(-1) === "file-0100.txt" &&
    (await page.locator(".pathbar-list .pathbar-msg").count()) === 1, JSON.stringify([bigNewest[0], bigNewest.at(-1)]));
  await page.locator(".pathbar-sort-btn.is-name").click();
  await page.waitForFunction(() =>
    document.querySelector(".pathbar-row .pathbar-row-name")?.textContent === "file-0000.txt");
  const bigByName = await rowNames();
  check("sort: re-sorting a truncated folder reads it again in the new order",
    bigByName.length === 500 && bigByName.at(-1) === "file-0499.txt" &&
    same(await lastListCall(), { path: "/home/user/big", sort: "name", descending: false }),
    JSON.stringify([bigByName.at(-1), await lastListCall()]));
  await page.locator(".pathbar-sort-btn.is-changed").click();
  await page.waitForFunction(() =>
    document.querySelector(".pathbar-row .pathbar-row-name")?.textContent === "file-0599.txt");
  check("sort: switching back to Updated returns to newest first",
    await page.evaluate(() => localStorage.getItem("pa.folderBrowserSort")) === JSON.stringify({ key: "changed", desc: true }));
  await page.keyboard.press("Escape");

  // 大きさ: 既定は横長（960×640、画面に収める）で、広いので左に「場所」列が出る
  await page.evaluate(() => localStorage.removeItem("pa.folderBrowserSize"));
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  // 開くアニメーション（scale）を終わらせてから実寸を測る
  const popBox = () => page.evaluate(() => {
    const pop = document.querySelector(".pathbar-pop");
    for (const a of pop.getAnimations()) a.finish();
    const r = pop.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom) };
  });
  const big = await popBox();
  const barTop = await page.evaluate(() => document.querySelector(".pane-pathbar-path").getBoundingClientRect().top);
  check("size: opens wide (960px) and stays above the bar",
    big.w === 960 && big.h >= 400 && big.bottom <= barTop, JSON.stringify({ big, barTop }));
  const sideItems = await page.$$eval(".pathbar-side-item .pathbar-side-name", (els) => els.map((el) => el.textContent));
  check("side: the wide browser lists the terminal's folder in a places column",
    await page.locator(".pathbar-side").isVisible() && sideItems[0] === "ターミナルのフォルダー", JSON.stringify(sideItems));
  // OS のファイルマネージャーと同じよく使うフォルダー（macOS は Finder の並び）
  await page.waitForFunction(() => document.querySelectorAll(".pathbar-side-item").length >= 6);
  const standard = await page.$$eval(".pathbar-side-item", (els) => els.map((el) => [
    el.querySelector(".pathbar-side-name").textContent, el.title,
  ]));
  check("side: macOS places list Finder's usual folders after Home",
    JSON.stringify(standard.slice(1, 6)) === JSON.stringify([
      ["ホーム", "/home/user"],
      ["アプリケーション", "/Applications"],
      ["デスクトップ", "/home/user/Desktop"],
      ["書類", "/home/user/Documents"],
      ["ダウンロード", "/home/user/Downloads"],
    ]), JSON.stringify(standard));
  await page.locator(".pathbar-side-item", { hasText: "ターミナルのフォルダー" }).click();
  check("side: choosing a place keeps the browser open without moving the terminal",
    (await page.locator(".pathbar-pop").count()) === 1);

  // 場所列の右端をドラッグすると列だけ広がり、一覧側の幅を残す上限で止まる。幅は次回も残る
  await page.evaluate(() => localStorage.removeItem("pa.folderBrowserSideWidth"));
  const sideWidth = () => page.evaluate(() => document.querySelector(".pathbar-side").offsetWidth);
  const dragSide = async (dx) => {
    const box = await page.locator(".pathbar-side").boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + dx, y, { steps: 4 });
    await page.mouse.up();
  };
  check("side: the places column opens at its default width", (await sideWidth()) === 240, String(await sideWidth()));
  await dragSide(120);
  check("side: dragging the column edge widens the places column", (await sideWidth()) === 360, String(await sideWidth()));
  await dragSide(400);
  check("side: the column stops where the list keeps 280px", (await sideWidth()) === 480, String(await sideWidth()));
  await dragSide(-400);
  check("side: the column does not shrink below its minimum", (await sideWidth()) === 140, String(await sideWidth()));
  await dragSide(160);
  await page.keyboard.press("Escape");
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  check("side: the column width is remembered for the next open", (await sideWidth()) === 300, String(await sideWidth()));
  const sideBox = await page.locator(".pathbar-side").boundingBox();
  await page.mouse.dblclick(sideBox.x + sideBox.width, sideBox.y + sideBox.height / 2);
  check("side: double-clicking the column edge restores the default width", (await sideWidth()) === 240, String(await sideWidth()));

  // 右上の角をドラッグすると縮み、大きさは次回も残る。狭いと場所列は隠れる
  const grip = await page.locator(".pathbar-grip.is-xy").boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - 460, grip.y + grip.height / 2 + 100, { steps: 4 });
  await page.mouse.up();
  const small = await popBox();
  check("resize: dragging the corner shrinks the browser and keeps it anchored to the bar",
    small.w === 500 && small.h === big.h - 100 && small.bottom === big.bottom, JSON.stringify({ big, small }));
  check("resize: a narrow browser hides the places column", await page.locator(".pathbar-side").isHidden());
  await page.keyboard.press("Escape");
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-pop");
  const reopened = await popBox();
  check("resize: the size is remembered for the next open", JSON.stringify(reopened) === JSON.stringify(small), JSON.stringify({ small, reopened }));
  await page.locator(".pathbar-grip.is-xy").dblclick();
  check("resize: double-clicking the corner restores the default size", (await popBox()).w === 960);
  await page.keyboard.press("Escape");


  // お気に入り: コピーの隣のボタンからメニューを開き、追加・ジャンプ・削除する。
  // 一覧はエクスプローラーのお気に入りと共有
  const favBtn = page.locator(".pathbar-fav-btn");
  const favorites = () => page.evaluate(async () =>
    (await import("/src/features/explorer/explorer.ts")).getExplorerFavorites().slice());
  const before = await favorites();
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  await favBtn.click();
  await page.waitForSelector(".pathbar-favs");
  check("favorites: the menu opens next to copy and offers adding the viewed folder",
    (await page.locator(".pathbar-fav-toggle").textContent()).includes("このフォルダーを追加") &&
    (await page.locator(".pathbar-fav-here").textContent()) === "proj");
  await page.locator(".pathbar-fav-toggle").click();
  const added = await favorites();
  check("favorites: adding stores the folder in the shared favorites and fills the star",
    added.includes("/home/user/proj") && added.length === before.length + 1 &&
    (await favBtn.getAttribute("class")).includes("is-on") &&
    (await page.locator(".pathbar-fav-row", { hasText: "proj" }).count()) === 1, JSON.stringify(added));
  await page.keyboard.press("Escape");
  check("favorites: Escape closes only the menu",
    (await page.locator(".pathbar-favs").count()) === 0 && (await page.locator(".pathbar-pop").count()) === 1);
  await page.locator(".pathbar-action", { hasText: "ルート" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "~");
  check("favorites: the star follows the viewed folder", !(await favBtn.getAttribute("class")).includes("is-on"));
  await favBtn.click();
  await page.locator(".pathbar-fav-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  check("favorites: choosing one switches the listing there without moving the terminal",
    (await page.locator(".pathbar-favs").count()) === 0 &&
    await page.evaluate(() => !window.__ptyWrites.some((w) => w.data.includes("proj'\r") && w.data.startsWith("cd '/home/user/proj'"))));
  await favBtn.click();
  await page.locator(".pathbar-fav-row", { hasText: "proj" }).hover();
  await page.locator(".pathbar-fav-row", { hasText: "proj" }).locator(".pathbar-fav-remove").click();
  check("favorites: × removes it from the shared favorites",
    JSON.stringify(await favorites()) === JSON.stringify(before) &&
    (await page.locator(".pathbar-fav-row", { hasText: "proj" }).count()) === 0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // ここへ移動: CLI 実行中は会話を引き継ぐ切り替えダイアログを、選んだパスで開く
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  await page.locator(".pathbar-action.is-primary").click();
  await page.waitForSelector("#move-directory-path");
  check("browser: Move here hands the folder to the directory switch dialog",
    (await page.locator("#move-directory-path").inputValue()) === "/home/user/proj");
  await page.keyboard.press("Escape");
  check("agent: nothing was spawned or cd'd into the running CLI",
    await page.evaluate((before) => window.__ptySpawns.length === 1 &&
      window.__ptyWrites.filter((w) => /^cd /.test(w.data)).length === before, cdWrites));

  // Esc で閉じるとペインへ戻る
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-pop");
  await page.keyboard.press("Escape");
  check("browser: Escape closes and returns focus to the terminal", await page.evaluate(async () => {
    const { panes } = await import("/src/workspace/state.ts");
    return !document.querySelector(".pathbar-pop") &&
      document.activeElement === [...panes.values()][0].term.textarea;
  }));

  await setAgent(null);
  await sweep();
  await page.waitForFunction(() => document.querySelector(".pane-pathbar-agent")?.hidden);
  check("path bar: stays after the CLI exits, dropping only the agent label",
    (await page.locator(".pane-pathbar").count()) === 1);

  // Finderを開く: 表示中フォルダーを Finder で開くだけで、一覧もターミナルも動かさない
  const writesBeforeOs = await page.evaluate(() => window.__ptyWrites.length);
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  await page.evaluate(() => { window.__revealedPaths = []; });
  await page.locator(".pathbar-action", { hasText: "Finderを開く" }).click();
  await page.waitForFunction(() => window.__revealedPaths?.length === 1);
  check("Finder: opens the shown folder in Finder and keeps the browser and terminal as they are",
    await page.evaluate(() => window.__revealedPaths[0]) === "/home/user/proj" &&
    (await page.locator(".pathbar-pop").count()) === 1 &&
    await page.evaluate(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent) === "proj" &&
    await page.evaluate((n) => window.__ptyWrites.length === n, writesBeforeOs));
  await page.keyboard.press("Escape");

  // 一覧の上: 表示中フォルダーのフルパスと「..」で1つ上の階層へ
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  const hereInfo = await page.evaluate(() => ({
    here: document.querySelector(".pathbar-here-path").textContent.replace(/\u200e/g, ""),
    upHidden: document.querySelector(".pathbar-up-row").hidden,
    up: document.querySelector(".pathbar-up-path").textContent.replace(/\u200e/g, ""),
    aboveList: document.querySelector(".pathbar-up-row").getBoundingClientRect().bottom <=
      document.querySelector(".pathbar-list").getBoundingClientRect().top + 0.5,
  }));
  check("here: shows the viewed folder's full path and a .. row for its parent above the list",
    hereInfo.here === "/home/user/proj" && !hereInfo.upHidden && hereInfo.up === "/home/user" && hereInfo.aboveList,
    JSON.stringify(hereInfo));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.locator(".pathbar-here .pathbar-row-copy").click();
  await page.waitForFunction(() => navigator.clipboard.readText().then((t) => t === "/home/user/proj"));
  check("here: the full path can be copied", true);
  await page.locator(".pathbar-up-row").click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "~");
  check("here: .. goes up one level and keeps the browser open",
    (await page.locator(".pathbar-pop").count()) === 1 &&
    (await page.evaluate(() => document.querySelector(".pathbar-here-path").textContent.replace(/\u200e/g, ""))) === "/home/user");
  await page.keyboard.press("Escape");

  // フルパスの区切りごとに押せる / 戻る・進むで辿った履歴を行き来する
  const crumbNow = () => page.evaluate(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent);
  const waitCrumb = (name) => page.waitForFunction((n) => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === n, name);
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  check("history: back and forward start disabled",
    await page.evaluate(() => [".pathbar-nav-back", ".pathbar-nav-forward"].every((sel) => document.querySelector(sel).disabled)));
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await waitCrumb("proj");
  await page.locator(".pathbar-row", { hasText: "src" }).click();
  await waitCrumb("src");
  const segs = await page.evaluate(() => [...document.querySelectorAll(".pathbar-here-seg")].map((b) => ({
    label: b.textContent, target: b.title, current: b.hasAttribute("aria-current"),
  })));
  check("here: each part of the full path is its own button",
    JSON.stringify(segs.map((s) => s.label)) === JSON.stringify(["/", "home", "user", "proj", "src"]) &&
    segs.at(-1).current && segs.slice(0, -1).every((s) => !s.current) && segs[2].target === "/home/user",
    JSON.stringify(segs));
  await page.locator(".pathbar-here-seg", { hasText: "home" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-here-path").textContent === "/home");
  check("here: clicking a path part lists that folder and keeps the browser open",
    (await page.locator(".pathbar-pop").count()) === 1);
  const backBtn = page.locator(".pathbar-nav-back");
  const fwdBtn = page.locator(".pathbar-nav-forward");
  check("history: back and forward sit on the same row as .. (up), left of it",
    await page.evaluate(() => {
      const row = document.querySelector(".pathbar-nav");
      const kids = [...row.children].map((el) => el.className);
      return !document.querySelector(".pathbar-pop-head .pathbar-nav-back") &&
        kids[0].includes("pathbar-nav-back") && kids[1].includes("pathbar-nav-forward") && kids[2] === "pathbar-up-row";
    }));
  await backBtn.click();
  await waitCrumb("src");
  await backBtn.click();
  await waitCrumb("proj");
  check("history: back retraces visited folders and enables forward",
    !(await fwdBtn.isDisabled()));
  check("history: back and forward show where they lead in the tooltip",
    (await backBtn.getAttribute("title")) === "戻る: /home/user" &&
    (await fwdBtn.getAttribute("title")) === "進む: /home/user/proj/src",
    JSON.stringify([await backBtn.getAttribute("title"), await fwdBtn.getAttribute("title")]));
  await fwdBtn.click();
  await waitCrumb("src");
  check("history: forward returns to the folder left by back", (await crumbNow()) === "src");
  await page.keyboard.press("Alt+ArrowLeft");
  await waitCrumb("proj");
  await page.keyboard.press("Alt+ArrowRight");
  await waitCrumb("src");
  check("history: Alt+Left / Alt+Right go back and forward", true);
  await backBtn.click();
  await waitCrumb("proj");
  await page.locator(".pathbar-up-row").click();
  await waitCrumb("~");
  check("history: a new move drops the forward history", await fwdBtn.isDisabled());
  await page.keyboard.press("Escape");

  // 行ごとのパスのコピー: ファイルにもフォルダーにも常に出ていて、押しても行は開かない
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  const rowButtons = await page.evaluate(() => [...document.querySelectorAll(".pathbar-row")].map((row) => {
    const b = row.querySelector("button");
    const r = b?.getBoundingClientRect();
    return {
      only: row.querySelectorAll("button").length === 1 && b.classList.contains("pathbar-row-copy"),
      visible: !!r && r.width > 0 && getComputedStyle(b).visibility === "visible" && getComputedStyle(b).opacity === "1",
      dir: row.classList.contains("is-dir"),
    };
  }));
  check("row copy: every file and folder row shows only a copy-path button, without hovering",
    rowButtons.length > 0 && rowButtons.some((r) => r.dir) && rowButtons.some((r) => !r.dir) &&
    rowButtons.every((r) => r.only && r.visible), JSON.stringify(rowButtons));
  const crumbBeforeCopy = await page.evaluate(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent);
  const dirRow = page.locator(".pathbar-row.is-dir").first();
  const dirPath = await dirRow.getAttribute("title");
  await dirRow.locator(".pathbar-row-copy").click();
  await page.waitForFunction((p) => navigator.clipboard.readText().then((t) => t === p), dirPath);
  check("row copy: copies the folder's full path and stays in the listing",
    (await page.evaluate(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent)) === crumbBeforeCopy &&
    (await page.locator(".pathbar-pop").count()) === 1 &&
    (await dirRow.locator(".pathbar-row-copy.is-done").count()) === 1);
  const fileRow = page.locator(".pathbar-row:not(.is-dir)").first();
  const filePath = await fileRow.getAttribute("title");
  await fileRow.locator(".pathbar-row-copy").click();
  await page.waitForFunction((p) => navigator.clipboard.readText().then((t) => t === p), filePath);
  check("row copy: copies a file's full path without opening the viewer",
    (await page.locator(".pathbar-pop").count()) === 1);
  await page.keyboard.press("Escape");

  // 左列（場所・お気に入り・最近使った場所）の行ごとのパスのコピー: 常に出ていて、押しても表示先は変わらない
  const sideSeed = await page.evaluate(async () => {
    const fav = await import("/src/features/explorer/explorer.ts");
    const recent = await import("/src/features/sidebar/recent-dirs.ts");
    const seed = { favorites: fav.getExplorerFavorites().slice(), recent: recent.getRecentDirs().slice() };
    fav.setExplorerFavorites([...seed.favorites, "/home/user/proj/src"]);
    recent.recordRecentDir("/tmp/work");
    return seed;
  });
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.waitForSelector('.pathbar-side-item[title="/Applications"]');
  const sideRows = await page.evaluate(() => {
    const out = [];
    let section = "";
    for (const el of document.querySelector(".pathbar-side").children) {
      if (el.classList.contains("pathbar-side-head")) {
        section = el.textContent;
        continue;
      }
      const buttons = [...el.querySelectorAll("button")];
      const b = buttons.at(-1);
      const r = b.getBoundingClientRect();
      out.push({
        section,
        path: el.title,
        copy: b.classList.contains("pathbar-side-copy") && b.title === "パスをコピー",
        visible: r.width > 0 && getComputedStyle(b).visibility === "visible" && getComputedStyle(b).opacity === "1",
        right: Math.round(r.right),
        remove: buttons.length === 2 && buttons[0].classList.contains("pathbar-side-remove"),
        fits: r.left >= el.querySelector(".pathbar-side-name").getBoundingClientRect().right,
      });
    }
    return out;
  });
  check("side copy: every place, favorite and recent row shows a copy-path button, without hovering",
    ["場所", "お気に入り", "最近使った場所"].every((s) => sideRows.some((r) => r.section === s)) &&
    sideRows.every((r) => r.copy && r.visible && r.fits), JSON.stringify(sideRows));
  check("side copy: the buttons line up at the row end, and only favorites keep × beside them",
    new Set(sideRows.map((r) => r.right)).size === 1 &&
    sideRows.every((r) => r.remove === (r.section === "お気に入り")), JSON.stringify(sideRows));
  const sideCrumb = () => page.evaluate(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent);
  const clipboardIs = (p) => page.waitForFunction((p) => navigator.clipboard.readText().then((t) => t === p), p);
  const crumbBeforeSide = await sideCrumb();
  const recentRow = page.locator('.pathbar-side-item[title="/tmp/work"]');
  await recentRow.locator(".pathbar-side-copy").click();
  await clipboardIs("/tmp/work");
  check("side copy: copies a recent place's full path without switching the listing",
    (await sideCrumb()) === crumbBeforeSide && (await page.locator(".pathbar-pop").count()) === 1 &&
    (await recentRow.locator(".pathbar-side-copy.is-done").count()) === 1);
  const favRow = page.locator('.pathbar-side-item[title="/home/user/proj/src"]');
  await favRow.locator(".pathbar-side-copy").click();
  await clipboardIs("/home/user/proj/src");
  check("side copy: copies a favorite's full path and keeps it in the favorites",
    (await sideCrumb()) === crumbBeforeSide && (await favorites()).includes("/home/user/proj/src") &&
    (await favRow.count()) === 1);
  await page.locator(".pathbar-side-item", { hasText: "ホーム" }).locator(".pathbar-side-copy").click();
  await clipboardIs("/home/user");
  check("side copy: a place copies its absolute path, not the ~ form", (await sideCrumb()) === crumbBeforeSide);
  // キーボード: ボタン上の Enter はコピーで、行の「表示先を切り替える」には渡さない
  await page.locator('.pathbar-side-item[title="/Applications"] .pathbar-side-copy').focus();
  await page.keyboard.press("Enter");
  await clipboardIs("/Applications");
  check("side copy: Enter on the focused button copies instead of opening the place",
    (await sideCrumb()) === crumbBeforeSide);
  await page.locator('.pathbar-side-item[title="/Applications"]').focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "Applications");
  check("side copy: Enter on the row itself still switches the listing there", true);
  await page.keyboard.press("Escape");
  await page.evaluate(async (seed) => {
    (await import("/src/features/explorer/explorer.ts")).setExplorerFavorites(seed.favorites);
    (await import("/src/features/sidebar/recent-dirs.ts")).setRecentDirs(seed.recent);
  }, sideSeed);

  // 新規セッション: 右下のボタンで表示中のフォルダーに作る（フォルダー行の操作はコピーだけ）
  const spawnsBefore = await page.evaluate(() => window.__ptySpawns.length);
  await page.locator(".pane-pathbar-path").click();
  await page.waitForSelector(".pathbar-row");
  await page.locator(".pathbar-row", { hasText: "proj" }).click();
  await page.waitForFunction(() => document.querySelector(".pathbar-crumb[aria-current]")?.textContent === "proj");
  await page.locator(".pathbar-action", { hasText: "新規セッション" }).click();
  await page.waitForFunction((n) => window.__ptySpawns.length > n, spawnsBefore);
  check("new session: the bottom button starts a session in the viewed folder",
    (await page.evaluate(() => window.__ptySpawns.at(-1).cwd)) === "/home/user/proj" &&
    (await page.locator(".pathbar-pop").count()) === 0);
  await page.close();

  // Windows ではエクスプローラーのクイックアクセスと同じ並び（アプリケーションは出さない）
  const win = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  await win.addInitScript(() => { window.__mockHostOs = "windows"; });
  await win.goto(BASE_URL);
  await win.waitForSelector(".pane-pathbar");
  await win.locator(".pane-pathbar-path").click();
  await win.waitForFunction(() => document.querySelectorAll(".pathbar-side-item").length >= 8);
  const winPlaces = await win.$$eval(".pathbar-side-item", (els) => els.map((el) => [
    el.querySelector(".pathbar-side-name").textContent, el.title,
  ]));
  check("side: Windows places list Explorer's usual folders after Home",
    JSON.stringify(winPlaces.slice(1, 8)) === JSON.stringify([
      ["ホーム", "C:/Users/user"],
      ["デスクトップ", "C:/Users/user/Desktop"],
      ["ダウンロード", "C:/Users/user/Downloads"],
      ["ドキュメント", "C:/Users/user/Documents"],
      ["ピクチャ", "C:/Users/user/Pictures"],
      ["ミュージック", "C:/Users/user/Music"],
      ["ビデオ", "C:/Users/user/Videos"],
    ]), JSON.stringify(winPlaces));
  await win.close();
}
