# WebDAV 下载断点续传重构计划

> 状态：核心实现已完成（Windows + Android 代码路径、进度/速率展示、日志、手动暂停/取消（熄屏/后台保持原生下载继续运行）、Mock Server 与单元测试已落地）；待完成 Android 11+ 真机稳定性矩阵与真实 WebDAV 服务端到端验收。
> 适用范围：**Windows 桌面端（Tauri）+ Android 11 及以上（Expo）的 WebDAV 书籍下载**
> 暂不支持 / 暂不考虑：iOS、macOS（Linux/Web 同样不在本次范围，继续保持现有下载逻辑，不启用断点续传）

---

## 1. 背景与目标

### 1.1 当前问题

移动端与桌面端 WebDAV 书籍下载当前都是“一次性完整下载”，中断后只能从 0 重新开始：

- Core 下载入口：`packages/core/src/sync/sync-files.ts` 的 `downloadBookFile()` / `downloadRemoteFileToPath()`
  - 每次生成随机临时路径 `makeTempTransferPath()`，并在 `finally` 中无论成功失败都删除；
  - 没有保存已下载字节、远端校验信息等续传状态。
- WebDAV 协议层：`packages/core/src/sync/webdav-client.ts` 的 `getFileToPath()` 只透传 `platform.downloadFile()`，无 Range 支持。
- Windows 平台层：`packages/app/src-tauri/src/transfer.rs` 的 `webdav_download_file` 以 `File::create()` 截断重建文件，从 0 开始流式写入。
- Android 平台层：`packages/app-expo/src/lib/platform/expo-platform-service.ts` 虽使用了 `expo-file-system/legacy` 的 `createDownloadResumable`，但从未传入 `resumeData`、从未 `pauseAsync()` 保存状态，失败即丢弃临时文件。
- 另一条移动端路径：WebDAV 导入浏览器通过 `WebDavImportService.downloadFile()` → `WebDavClient.get()` 使用 XHR `arraybuffer` 整文件进内存，不支持流式与续传（本次可作为二期扩展）。

### 1.2 目标

- Android 11+ 与 Windows 上的 WebDAV 书籍下载支持断点续传：断网、超时、App 切后台/被杀、用户取消、下载失败后，再次下载可从已落盘字节继续。
- 续传条件不满足或远端文件发生变化时，自动安全降级为完整下载，**绝不生成损坏文件**。
- **Android 11+ 必须稳定、不能崩溃**：所有异常情况（网络错误、进程被杀、磁盘不足、元数据损坏、服务端忽略 Range、并发/重复点击等）都要降级为可恢复的错误提示或安全重下，不允许出现崩溃、ANR、OOM 或文件损坏。
- 不破坏 Windows 现有下载行为、非 WebDAV 后端（S3/LAN）以及现有同步流程。

### 1.3 验收标准

1. 存在部分文件时，重试请求携带 `Range: bytes=N-`；服务端返回 `206` 时只传输剩余字节，进度按绝对字节数展示。
2. 服务端不支持 Range（返回 `200`）时自动完整重下，最终文件正确。
3. 本地已有 `.part` 时若服务端返回 `200`（追加写入会损坏文件），能检测到并删除部分文件后重新完整下载。
4. 远端 `ETag` / `Last-Modified` / 文件大小变化时丢弃部分文件并重下。
5. Android 11+：
   - 下载中切后台、断网、强杀 App、重启 App 后再下载，能续传或安全重下；
   - 大文件下载不进入 JS 堆内存，不发生 OOM/ANR；
   - 所有失败路径均有明确错误处理，无未捕获异常、无原生崩溃。
6. Windows：
   - 下载中断后重试发出 Range 请求并从断点继续；
   - 文件写入失败（磁盘不足、路径异常、目标被占用）返回错误而非 panic/崩溃。
7. 现有 `downloadBookFile` 的新路径 / 旧路径 / 标题匹配回退逻辑行为不变。
8. 可观测性：任一次下载/续传的完整决策链都能从日志还原（是否续传、从多少字节开始、为何回退/重下、最终校验结果），且日志中不得出现密码、Authorization、Cookie 等敏感信息。
9. 进度展示：WebDAV 下载过程中（Android 与 Windows）除了加载动画外，必须清晰展示**实时速率**、**已下载大小**、**总大小**（总大小未知时展示已下载大小与速率），以及百分比/进度条；续传后已下载大小为绝对累计值，速率反映当前最近一段时间的实际速度。不能只有一个旋转图标。

---

## 2. 平台范围与策略

| 平台 | 本次支持 | 实现方式 | 说明 |
|---|---|---|---|
| Windows 桌面端（Tauri） | ✅ | Rust `reqwest` 流式 + Range + 追加写 `.part` | 仅 Windows 验证；不针对 macOS/Linux 做适配与验收 |
| Android 11+（API 30+） | ✅ | `expo-file-system/legacy` `createDownloadResumable` | 重点是稳定性与异常兜底，需覆盖 Android 11/12/13/14/15 真机/模拟器测试 |
| iOS | ❌ | 保持现状 | 本次不实现、不验证，不引入 iOS 专属 `resumeData` 逻辑 |
| macOS | ❌ | 保持现状 | 不启用断点续传，不回归测试 |
| Linux / Web | ❌ | 保持现状 | 不启用断点续传 |

> 架构上保留能力探测与降级：若平台未提供可续传能力（包括 macOS/iOS/Linux/Web），自动走现有完整下载路径。

---

## 3. 核心设计

### 3.1 稳定的部分文件与侧车元数据

不再使用随机临时路径，改为按“书 ID + 实际命中的远端路径”生成稳定路径：

```
<appData>/.downloads/<bookId>-<hash(remotePath)>.part
<appData>/.downloads/<bookId>-<hash(remotePath)>.part.json
```

侧车元数据（JSON）：

```ts
interface DownloadResumeMeta {
  version: 1;
  backendType: "webdav";
  bookId: string;
  remotePath: string;        // 实际命中的 new / legacy / title 路径
  totalSize?: number;        // 远端 Content-Length / PROPFIND getcontentlength
  etag?: string;             // PROPFIND getetag（去引号后）
  lastModified?: number;     // PROPFIND getlastmodified 时间戳
  downloadedBytes: number;   // 已落盘字节数（下载过程中定期更新/结束时校验）
  updatedAt: number;
}
```

设计要点：

- **原子写入元数据**：先写 `.part.json.tmp`，再 rename 覆盖 `.part.json`，避免半写 JSON 导致解析失败；解析失败一律视为无状态并清理重建。
- **稳定路径与真实远端路径绑定**：`downloadBookFile` 会依次尝试新布局路径、旧路径、标题匹配路径；每个候选路径使用不同的 part key，禁止跨路径复用同一 `.part`，避免拼接不同文件。
- **成功收尾**：
  1. 校验最终文件大小与已知总大小一致（未知大小时至少校验非 0 / 与响应长度一致）；
  2. 二次确认远端元数据未变化（ETag/大小）；
  3. 原子移动到正式书籍路径（同磁盘同目录内 rename；Windows 上注意目标存在时先安全替换）；
  4. 删除 `.part` 与 `.part.json`。
- **失败保留**：网络错误、超时、用户暂停/取消、进程被杀时保留 `.part` 与元数据，供下次续传。
- **清理策略**：
  - 远端 404 / 文件身份变化 / 数据校验失败时删除 part 与元数据；
  - 过期 part 清理（如 7 天未更新）；
  - 删除书籍、同步删除、切换远端源时清理对应的 `.part` 与元数据；
  - 启动时对 `.downloads` 目录做一次安全清理（忽略无法识别的文件，不抛错）。

### 3.2 接口层扩展（保持向后兼容）

- `IPlatformService`（`packages/core/src/services/platform.ts`）新增可选能力：

```ts
interface ResumableDownloadOptions extends FileTransferOptions {
  /** 已下载字节偏移，从该位置继续请求 Range */
  resumeFrom?: number;
}

interface ResumableDownloadResult {
  status: number;            // 200 / 206 等
  totalBytes?: number;       // 远端总大小
  bytesWritten?: number;     // 本次写入字节数
  restartedFromZero?: boolean; // 服务端不支持 Range、已从头重下
}

downloadResumable?(
  url: string,
  filePath: string,
  options?: ResumableDownloadOptions,
): Promise<ResumableDownloadResult>;
```

  - 保留现有 `downloadFile()`，不破坏旧调用；
  - 桌面端和 Android 各自实现 `downloadResumable`，未实现的平台自动回退 `downloadFile`。
- `ISyncBackend`（`packages/core/src/sync/sync-backend.ts`）新增可选能力：

```ts
downloadToPathResumable?(
  path: string,
  localPartPath: string,
  options?: {
    resumeFrom?: number;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<ResumableDownloadResult>;
```

  - `WebDavBackend` 实现；S3/LAN 不实现时继续走现有逻辑。
- `ISyncAdapter` 增加/确认原子移动能力（如 `renameFile` / `moveFile`），供 core 在成功收尾时把 `.part` 原子替换为正式书籍文件。

---

## 4. 平台层实现

### 4.1 Android 11+（Expo）

文件：`packages/app-expo/src/lib/platform/expo-platform-service.ts`（可拆分为独立模块管理下载任务与状态）。

实现方式：

- 使用 `expo-file-system/legacy` 的 `createDownloadResumable(url, partPath, options, callback, resumeData)`：
  - `resumeData` 传已下载字节的字符串形式（Android 原生层会添加 `Range: bytes=<resumeData>-` 并以追加模式打开文件）；
  - 使用原生流式写入，**禁止**回退到 `WebDavClient.get()` / XHR `arraybuffer` 整文件进内存下载大书。
- 下载结束后检查原生返回的 `status` 与响应头：
  - `206`：续传成功，进入大小与元数据校验；
  - `200` 且 `resumeFrom > 0`：服务端忽略了 Range，原生追加已导致文件损坏 → 删除 `.part` 与元数据，自动完整重下一次；
  - `416`：若 part 大小等于已知远端总大小则按已完成处理并校验，否则删除重下；
  - 其他非 2xx：返回带状态码的错误，保留 part 供重试。
- 暂停/取消：调用 `pauseAsync()` 获取当前已写字节并更新元数据；取消时同时停止任务并保留可续传数据（除非用户显式清空）。
- 切后台 / 断网处理：
  - 监听 `AppState` 与 `expo-network`，下载中切后台或断网时主动暂停并落盘状态，避免 Android 在后台被系统限制/杀进程导致状态丢失；
  - 下次回到前台或用户再次点击下载时从 part 偏移续传。
- **Android 11+ 稳定性专项要求（必须满足）**：
  - **不崩溃**：所有原生调用（`createDownloadResumable`、`downloadAsync`、`pauseAsync`、文件读写）统一 `try/catch`，错误转为 `DownloadBookOutcome = "error"`，不允许未捕获 Promise 拒绝导致 RN 崩红屏或原生崩溃。
  - **不 OOM/ANR**：下载全程走原生流式写盘，不在 JS 持有整文件；进度回调按合理频率节流后再更新 React 状态。
  - **不损坏文件**：
    - 续传前校验 `.part` 存在、大小等于元数据记录的偏移（不一致则以实际文件大小为准或清理重下）；
    - 校验服务端 `ETag` / `Last-Modified` / 大小未变化；
    - 处理 `200` 追加损坏、`416`、408/5xx、连接中断等所有分支；
    - 最终大小校验通过后才原子替换正式文件。
  - **进程被杀/重启**：状态全部落盘在文件系统（`.part` + `.part.json`），不依赖内存状态；重启后重新读取并校验，损坏或缺失则从 0 开始，不得抛异常。
  - **磁盘空间**：开始前/续传前检查可用空间（`getFreeDiskStorageAsync`，若可用），不足时给出明确提示并保留现有 part，不写坏文件。
  - **并发与重复点击**：按 `bookId` 加内存锁（下载中禁止重复发起同一本书），并防止两个任务同时写同一个 `.part`。
  - **目标文件被占用/替换失败**：rename/替换失败时保留 `.part` 并返回错误，不删除已有正式文件。
  - **进程级兼容**：Android 11（API 30）到最新版本均使用应用私有目录，不依赖已废弃存储权限。

### 4.2 Windows 桌面端（Tauri / Rust）

文件：`packages/app/src-tauri/src/transfer.rs`、`packages/app/src-tauri/src/lib.rs`、`packages/app/src/lib/platform/tauri-platform-service.ts`。

实现方式：

- 扩展/新增 Rust 命令（如 `webdav_download_file` 增加 `resume_from: Option<u64>`，返回值包含 `status`、`total_bytes`、`restarted_from_zero` 等）：
  - `resume_from > 0` 时自动附加请求头 `Range: bytes=<resume_from>-`；
  - 响应 `206`：以追加模式（`OpenOptions::append(true)`）打开 `.part` 写入；
  - 响应 `200`：服务端不支持 Range 或文件已变化，**截断重建** `.part` 从头写入（`File::create`），并返回 `restarted_from_zero: true`；
  - 响应 `416`：返回可识别错误，由 JS 层校验 part 大小是否已等于总大小，否则清理重下；
  - 响应 4xx/5xx/网络错误：保留 part 并返回错误（现有 `send_with_retry` 保留，但注意不要对带 Range 的请求无限重试造成语义混乱）。
- 流式写入保持现有 chunk 方式，进度通过 Channel 上报 `loaded`（续传时叠加偏移）与 `total`。
- **Windows 稳定性要求**：
  - 文件替换注意 Windows 语义：`std::fs::rename` 在目标已存在时会失败，需先处理目标文件（同盘临时备份/替换），且 `.part` 与目标放在同一目录/卷以避免跨卷移动失败；
  - 所有失败路径返回 `Err(String)`，禁止 `unwrap` / `expect` 导致 panic；
  - 磁盘不足、文件占用、权限错误、删除失败都转为明确错误，保留可续传 part；
  - Rust 改动保持跨平台可编译，但仅以 Windows 作为验收目标，不验证 macOS/Linux 的续传行为。
- `TauriPlatformService` 增加 `downloadResumable()`，调用新/扩展后的命令并映射返回结果；未支持时回退现有 `downloadFile`。

### 4.3 非目标平台

- iOS、macOS、Linux、Web：不实现 `downloadResumable`，`sync-files.ts` 通过能力检测走原有下载逻辑，不引入新行为。

---

## 5. WebDAV 协议层

文件：`packages/core/src/sync/webdav-client.ts`、`packages/core/src/sync/webdav-backend.ts`。

1. **远端元数据查询**
   - 复用现有 PROPFIND Depth 0 解析（`DavResource` 已包含 `contentLength`、`lastModified`、`etag`），封装 `statFile(path)`。
   - 下载前与侧车元数据比对；不一致或字段缺失（至少大小/时间可获取时）则丢弃 part 重下。

2. **Range 能力探测**
   - 存在可续传 part 时，发送小请求 `Range: bytes=0-0`：
     - `206` + `Content-Range`：支持 Range；
     - `200`：不支持，禁用续传并完整下载；
     - 其他异常 / 超时：本次按不支持处理，完整下载；
   - 探测结果按 host/session 缓存，避免每次请求探测；
   - 探测请求失败不得影响正常完整下载路径。

3. **响应头读取修正**
   - `ExpoPlatformService._fetchWithXHR` 当前构造的 `Response.headers` 为空 `new Headers()`，JS 层无法读取 `Content-Range` / `ETag` 等。需解析 `xhr.getAllResponseHeaders()` 填充真实响应头，供探测与元数据使用（注意保留现有对非 ASCII 响应头的兼容回退逻辑）。

4. **WebDavClient / WebDavBackend 可续传下载**
   - `WebDavClient.downloadResumable(path, partPath, options)` 调用 `platform.downloadResumable`，透传 headers、allowInsecure、resumeFrom、进度与返回结果；
   - `WebDavBackend.downloadToPathResumable()` 实现 `resolvePath` 后的调用；
   - 平台不支持时返回不支持信号，让 core 回退现有 `getFileToPath` / `getWithProgress`。

---

## 6. Core 同步下载状态机

文件：`packages/core/src/sync/sync-files.ts`。

重构 `downloadRemoteFileToPath()` 与 `downloadBookFile()`：

1. **候选路径与 part 绑定**
   - 为每个候选远端路径生成独立 part key；切换候选时使用各自 part。
   - 候选返回 `404` 时清理该候选的 part/meta。

2. **单次下载流程**
   - 读取 `.part` 与 `.part.json`：
     - 无元数据 / 元数据损坏 / 大小非法 → 清理后从 0 开始；
     - 有元数据 → 查询远端 `statFile`，比对 `etag` / `lastModified` / `totalSize`；
     - 一致且平台支持续传、Range 探测通过 → 以 `resumeFrom = 实际 part 大小` 续传；
     - 不一致或服务端不支持 Range → 删除 part，完整下载。
   - 进度回调统一为绝对字节（偏移 + 本次已下）；下载过程中定期/关键节点更新元数据。
   - 完成后执行校验（大小、必要时的远端二次 stat），原子移动到正式路径并清理 `.part` / `.part.json`。
   - 失败处理：
     - 网络错误 / 超时 / 5xx / 用户暂停或取消：保留 part 与元数据，返回可续传错误；
     - Range 不兼容、服务端返回 200 追加损坏、校验失败、远端身份变化：清理 part 后自动完整下载一次；
     - 404：清理并交给上层尝试下一候选路径。

3. **重试策略**
   - 对可重试错误做有限次自动重试（如 2 次，指数退避），每次复用 part 续传；
   - 仍失败则 `book.syncStatus` 保持 `"remote"`，用户再次点击下载继续续传；不得把半成品放到正式书籍路径。

4. **并发与清理**
   - 按 `bookId` 加内存下载锁，防止重复点击并发写同一 part。
   - 启动/同步时清理过期 part 与已删除书籍的残留。
   - 预留 feature flag，可在设置或构建配置中关闭续传回退旧逻辑。
   - 桌面端未实现能力时保持原行为。

5. **进度与速率统计（core 统一计算）**
   - 在 core 中提供统一的进度跟踪器（`DownloadProgressTracker`），对外输出：

```ts
export interface DownloadProgressStats {
  downloaded: number;        // 绝对已下载字节（含续传前的 part 大小）
  total: number;             // 远端总大小；0 表示未知
  bytesPerSecond: number;    // 当前平滑速率（B/s）
  etaSeconds?: number;       // total > 0 且速率有效时计算的剩余时间
  phase: "downloading" | "paused" | "resuming";
}
```

   - **已下载**：续传场景必须叠加起始偏移（`resumeFrom + 本次写入`），不能只显示本次传输字节。
   - **速率**：基于滑动时间窗口（如最近 3–5 秒）计算，使用 EMA/窗口平均平滑，避免因 chunk 回调频率抖动；暂停后清空采样，恢复/续传后重新开始采样，仅反映当前传输速度，不把暂停期间的耗时或历史平均值计入。
   - **总大小**：优先使用远端 `totalSize`（PROPFIND / Content-Length / Content-Range），缺失时为 0（未知），UI 需要适配未知总大小。
   - **ETA**：仅在 `total > 0` 且 `bytesPerSecond > 0` 时计算；否则不展示。
   - **回调节流**：速率采样可在数据到达时进行，但向 UI/Store 发出的进度回调应节流（如 ≥300ms 间隔，沿用现有进度节流思路），避免高频 `setState` 造成 Android 掉帧/ANR。
   - 暂停/恢复/重试/重下时正确重置或更新 `phase` 与速率采样；回退完整重下时 `downloaded` 归零重新累计。

---

## 7. 下载 UI 交互

文件：`packages/app-expo/src/screens/library/useBookDownload.ts`、`LibraryScreen.tsx`、`packages/app-expo/src/components/library/BookCard.tsx`；Windows 侧 `packages/app/src/lib/library/open-book.ts`、`packages/app/src/stores/download-progress-store.ts`、`packages/app/src/components/home/BookCard.tsx` 及对应下载状态展示。

### 7.1 进度信息展示要求（Android + Windows）

下载中的书籍卡片（以及存在详情/列表下载状态的地方）不能只显示旋转图标，必须展示完整进度信息：

```
[spinner] 下载中 42%
[████████░░░░░░░░░░]              ← 进度条（total 已知时确定进度，未知时不确定动画/隐藏）
已下载 12.3 MB / 100.0 MB
1.2 MB/s · 剩余约 1 分 10 秒      ← 速率（+ ETA，可选，仅 total 已知且速率有效）
```

- **必显字段**：
  - 实时速率，如 `1.2 MB/s`；
  - 已下载大小，如 `12.3 MB`；
  - 总大小，如 `100.0 MB`（total 已知时）。
  - 百分比与进度条（total 已知时）；`total === 0`（未知）时隐藏百分比/确定进度条与 ETA，仍必须显示「已下载 x MB · y MB/s」。
- **状态展示**：
  - 下载中：`下载中 42%` + 进度条 + 已下载/总大小 + 速率（+ ETA）；
  - 续传中：同样字段，已下载为绝对累计值（如从 40 MB 续传到 42 MB 则显示 `42.0 MB / 100.0 MB`），速率按恢复后的新一段计算；
  - 已暂停：「已暂停 · 12.3 MB / 100.0 MB」，不显示实时速率或显示 `--`，提供继续操作；
  - 回退完整重下：`downloaded` 归零重新计算并展示，可短暂提示重新下载原因；
  - 完成后：进度到 100% 并随覆盖层/状态切换消失。
- **格式规范**：
  - 字节大小使用二进制单位（B / KB / MB / GB，1024 进制），保留 1 位小数（B 可整数）；
  - 速率显示为 `x.x MB/s`，过小值可显示 `x KB/s`；
  - ETA 格式化为 `剩余约 x 分 y 秒`（秒级/分钟级，按 i18n 本地化）；
  - 数字使用固定宽度（桌面 `tabular-nums`，RN 使用等宽数字/固定行高）减少跳变闪烁；
  - 文案通过 i18n key 提供中英文及其他现有语言，不使用硬编码。
- **布局与性能**：
  - Android 书卡覆盖层较窄：采用紧凑两到三行布局（标题+百分比、进度条、已下载/总量、速率/ETA），保证小屏不溢出、不遮挡关键信息，浅色/深色封面下可读（半透明遮罩 + 白色文字）；
  - 进度更新走节流后的 Store/State（建议 300ms–1s 级别），避免每次 chunk 回调重渲染整个书库列表；速率数字按窗口平滑，避免快速抖动；
  - Windows 书卡覆盖层、详情弹窗/列表若显示下载状态也同步展示速率、已下载、总大小；`DownloadProgress` 类型统一从 core 导出，避免 mobile 与 desktop 各自维护不一致结构。
- **其他交互**：
  - 支持暂停/继续/取消（Android 停止任务并落盘；Windows 可通过取消当前下载并保留 part，或后续再评估）。
  - Android 切后台/断网时自动暂停并保留 part；用户回到应用后再次点击即可续传（或恢复自动续传需单独评估流量/电量）。
  - 防抖/防错：`total` 变化、续传偏移、`NaN/负数` 速率等异常值必须钳制为合法显示，不得出现 `NaN%`、负字节数或崩溃；
  - 错误提示区分：
    - 可续传失败：「下载已暂停，可继续下载」；
    - 服务端不支持续传：静默回退完整下载；
    - 远端文件已变化：提示重新下载。
  - 防止同书重复发起下载；所有异常都以 toast/Alert 呈现，不导致界面崩溃。

### 7.2 UI 数据契约

- `useBookDownload` 与桌面 `useDownloadProgressStore` 使用统一结构（core 导出）：

```ts
interface DownloadProgressView {
  downloaded: number;
  total: number;
  bytesPerSecond: number;
  etaSeconds?: number;
  phase: "downloading" | "paused" | "resuming";
}
```

- 进度回调由 core `downloadBookFile` 统一提供（见第 6 节），UI 层只负责展示与格式化，不在 UI 层自行根据回调频率推算速率。
- 抽出纯函数格式化工具（如 `formatBytes`、`formatSpeed`、`formatEta`），便于单元测试与两端复用。

---

## 8. 日志跟踪设计

### 8.1 目标与原则

- **可还原整条决策链**：一次下载从开始、探测、续传判定、请求结果、重试、回退、校验到最终落盘/失败，每一步都有结构化事件，能回答“为什么续传/为什么重下/为什么失败”。
- **统一前缀与事件模型**：
  - TypeScript 侧统一使用 `[WebDAVDownload]` 前缀；
  - Rust 侧统一使用 `[webdav_download]` 前缀（`eprintln!`，与现有 `lib.rs` 日志风格一致）；
  - 事件采用 `event=... key=value` 的可 grep 文本格式（字段值按需 JSON 转义），便于 Android logcat、Windows 控制台与日志抓取工具过滤。
- **安全脱敏**：严禁输出密码、`Authorization` 头、Cookie、完整带凭据的 URL、文件内容；日志中的 URL 仅保留 origin + path（去除 query 与 userinfo），或仅记录 `remotePath`。
- **低开销**：生命周期事件使用 `info`；Range 探测细节、进度检查点使用 `debug`（默认关闭或仅开发模式开启）；进度日志必须节流（如每 5 秒或每变化 ≥5% 输出一次），禁止按 chunk 打印；日志写入失败不得影响下载流程。
- **可注入 Logger**：Core 定义轻量 `DownloadLogger` 接口（`info/debug/warn/error(event, fields)`），默认实现写 `console`（TS）或 `eprintln!`（Rust）；单元测试注入内存 sink 断言事件序列，不依赖对 `console.log` 的脆弱 mock。

### 8.2 事件与字段规范

公共字段：

| 字段 | 说明 |
|---|---|
| `ts` | ISO 时间戳 |
| `level` | info / debug / warn / error |
| `platform` | `android` / `windows` / `other` |
| `bookId` | 书籍 ID |
| `remotePath` | 实际尝试的远端路径（不含主机凭据） |
| `candidate` | `new` / `legacy` / `title` |
| `partKey` | part 文件 key（hash），不记录完整本地绝对路径也可 |
| `attempt` | 第几次尝试 |
| `resumeFrom` | 本次请求的续传起始偏移 |
| `downloaded` | 当前绝对已下载字节数（含续传前部分） |
| `totalSize` | 远端总大小 |
| `bytesWritten` | 本次写入字节数 |
| `speedBps` | 平滑后的当前速率（B/s，仅 debug/进度日志） |
| `status` | HTTP 状态码（200/206/416/4xx/5xx 等） |
| `reason` | 判定/回退原因码 |
| `durationMs` | 耗时 |
| `errorCategory` | 错误分类 |

枚举约定：

- **续传判定 reason**：`meta-missing`、`meta-corrupt`、`part-missing`、`part-size-used`、`etag-changed`、`lastmodified-changed`、`size-changed`、`meta-valid`、`range-supported`、`range-unsupported`、`range-probe-failed`。
- **回退/重下 reason**：`server-ignored-range-200`、`range-416-restart`、`resume-invalid-restart`、`size-mismatch-restart`、`remote-changed-restart`、`direct-transfer-unsupported`。
- **errorCategory**：`network`、`timeout`、`auth`、`not-found`、`http-4xx`、`http-5xx`、`io`、`disk-full`、`paused`、`cancelled`、`meta-io`、`platform-unsupported`、`unknown`。

### 8.3 关键检查点（必须打点）

| 事件 | 关键字段 | 用于排查 |
|---|---|---|
| `download.start` | bookId, remotePath, candidate, platform, existingPartBytes, metaPresent | 是否识别到历史 part |
| `download.stat` | totalSize, etag, lastModified, status | 远端元数据获取是否正常 |
| `download.probe` | resumeFrom, rangeSupported, probeStatus, cached, durationMs | Range 探测结果与原因 |
| `download.decision` | mode=resume/full, resumeFrom, reason | **为什么续传或重下** |
| `download.request` | attempt, resumeFrom, partPath(optional) | 实际发出的请求参数 |
| `download.pause` / `download.cancel` | persistedBytes, metaUpdated | Android 暂停/取消落盘 |
| `download.retry` | attempt, errorCategory, delayMs, resumeFrom | 自动重试与续传 |
| `download.progress`（节流） | loaded, total, percent, speedBps | 进度是否连续、速率是否异常（仅 debug） |
| `download.result` | status, bytesWritten, totalSize, resumed, durationMs | 206/200/416 分支结果 |
| `download.fallback` | reason, fromStatus, action | 回退完整下载原因 |
| `download.validation` | expectedSize, actualSize, etagBefore, etagAfter, ok | 文件是否完整、远端是否变化 |
| `download.finalize` | outcome=ok, moved, cleaned, totalDurationMs | 原子替换与清理是否完成 |
| `download.error` | errorCategory, message, status, preservePart, attempt | 失败保留/丢弃策略 |
| `download.cleanup` | reason, removedPart, removedMeta | 过期/404/切换候选清理 |

平台层与 Rust 侧额外记录：

- **Android**：传给 `createDownloadResumable` 的偏移（`resumeData` 仅记录数值偏移，不记录文件内容）、原生返回的 `status`、是否发生 `200` 追加、`pauseAsync` 返回偏移、捕获到的异常 message。
- **Windows**：请求是否带 `Range`、响应状态、写入模式（append/truncate）、错误字符串、文件替换结果；禁止输出 headers 原文。
- **元数据读写**：`.part.json` 写入失败/解析失败时输出 `warn`（`meta-corrupt`、`meta-io`）并记录后续清理动作。

### 8.4 日志采集与开关

- **Android 开发/验证**：
  - Metro 控制台或 `adb logcat -s ReactNativeJS:V | grep WebDAVDownload`；
  - 可增加环形内存缓冲（最近 N 条事件，含 `download.error`）用于诊断导出或附带反馈，不落敏感信息。
- **Windows 开发/验证**：
  - `pnpm tauri dev` 的前端控制台与 Tauri 进程 stderr（`eprintln!` 输出）；
  - 过滤 `[WebDAVDownload]` / `[webdav_download]`。
- **级别控制**：默认 `info`（生命周期、判定、回退、错误、校验）；`debug` 输出探测细节与节流进度。通过开发构建/环境变量/调试开关启用，避免生产刷屏。
- **反馈诊断（建议）**：在设置/反馈诊断信息中附加最近一次下载事件摘要（脱敏后），便于用户反馈问题时定位。

### 8.5 日志示例（续传成功链路）

```text
[WebDAVDownload] download.start bookId=book-1 remotePath=/readany/data/books/xxx/book.epub candidate=new platform=android existingPartBytes=1048576 metaPresent=true
[WebDAVDownload] download.stat totalSize=5242880 etag="a1b2" lastModified=1730000000000 status=200
[WebDAVDownload] download.probe resumeFrom=1048576 rangeSupported=true probeStatus=206 cached=false durationMs=182
[WebDAVDownload] download.decision mode=resume resumeFrom=1048576 reason=meta-valid
[WebDAVDownload] download.request attempt=1 resumeFrom=1048576
[WebDAVDownload] download.result status=206 bytesWritten=4194304 totalSize=5242880 resumed=true durationMs=15320
[WebDAVDownload] download.validation expectedSize=5242880 actualSize=5242880 etagBefore=a1b2 etagAfter=a1b2 ok=true
[WebDAVDownload] download.finalize outcome=ok moved=true cleaned=true totalDurationMs=15700
```

---

## 9. 测试方法

### 9.1 分层测试策略

| 层级 | 方式 | 覆盖重点 |
|---|---|---|
| 单元测试 | Vitest（core、app-expo）+ `cargo test`（Rust） | 状态机分支、平台层状态码处理、元数据/校验/清理、日志事件断言 |
| 契约/集成测试 | 本地 Mock WebDAV Server + WebDavBackend 在 Node 环境直连 | Range 请求头、206/200/416、ETag 变化、断流重试、请求次数与字节数断言 |
| Android 端到端 | 真机/模拟器 + `adb reverse` 指向 Mock Server 或真实 WebDAV | 断网、切后台、强杀、重启、磁盘不足、大文件、崩溃/ANR 监控 |
| Windows 端到端 | 桌面端 + Mock Server 或真实 WebDAV | 中断续传、200 回退、文件占用/替换失败、进程重启、无 panic |
| 回归 | 现有测试套件 + 手工冒烟 | 非目标平台、S3/LAN、同步流程、桌面既有下载 |

### 9.2 本地 Mock WebDAV Server（测试基座）

新增仅用于开发/测试的轻量 HTTP Server（建议放在 `scripts/` 或测试工具目录，不打包进应用），提供可控行为与请求记录：

- **可配置行为（通过路径/查询参数/控制端点切换）**：
  - 正常支持 `Range`（206 + `Content-Range`，可按配置限制最大返回块大小模拟慢速）；
  - 忽略 `Range`（始终 200 完整响应，用于验证 Android 追加损坏检测）；
  - 在下载 N 字节后主动断开连接（模拟网络中断）；
  - 两次请求之间更换 `ETag` / 大小（模拟远端文件变化）；
  - 返回 `416 Range Not Satisfiable`；
  - 返回 401 / 404 / 500；
  - 流式 chunked 响应（无 `Content-Length`）。
- **记录与断言接口**：
  - 写入本地 JSON/控制端点（如 `/__requests`）记录每个请求的方法、路径、`Range` 头、返回状态、发送字节数；
  - 测试据此断言：第 2 次请求带 `Range: bytes=<N>-`、服务端实际发送字节数 < 文件总大小、失败后未发送完整文件等。
- **使用方式**：
  - Core/Node 集成测试直接启动该 Server（随机端口），用真实 HTTP 请求跑 `WebDavBackend`；测试用 `FileTransfer` 替代平台层时可复用同一套协议分支；
  - Android 验证：PC 启动 Server，`adb reverse tcp:<port> tcp:<port>`，应用内配置 WebDAV 地址指向 `http://127.0.0.1:<port>`；
  - Windows 验证：直接配置指向 `http://127.0.0.1:<port>`。

### 9.3 自动化测试用例

- **Core（Vitest + FakeBackend/FakeAdapter）**：
  1. 首次下载写 part → 校验 → 原子移动 → 清理侧车；
  2. 中断保留 part/meta，重试携带偏移并只写剩余内容，进度为绝对字节；
  3. ETag / 大小 / 修改时间变化时丢弃 part 完整重下；
  4. 服务端不支持 Range 时完整下载成功且不使用 part；
  5. 续传遇到 `200` 追加风险时检测并清理重下；
  6. `416` 且 part 已完整时正确收尾，否则清理重下；
  7. `404` 清理 part 并正确进入旧路径/标题回退；
  8. 并发下载防护；过期 part 清理；元数据 JSON 损坏时安全重建；
  9. 自动重试次数上限与退避；
  10. 日志事件序列/原因码断言（注入内存 Logger）：`decision=resume`、`fallback` reason、`validation.ok`、失败 `errorCategory`；
  11. 脱敏断言：日志输出中不包含测试密码/Authorization 值；
  12. 进度跟踪器（`DownloadProgressTracker`）：绝对已下载随续传偏移累加；滑动窗口速率平滑且不为 NaN/负数；暂停清空采样、恢复重新采样；回退重下时归零；`total=0` 时 `etaSeconds` 为 undefined；节流后回调频率合理；
  13. 格式化纯函数测试：`formatBytes`（B/KB/MB/GB、1024 进制、1 位小数）、`formatSpeed`、`formatEta`、未知总大小/0 字节/异常值兜底。
- **Android 平台层（Vitest mock `expo-file-system/legacy`）**：
  - 偏移透传为 `resumeData` 字符串；
  - 正确区分 206/200/416 与非 2xx；
  - 所有原生抛错都被捕获并转为错误结果（不出现未处理 rejection）；
  - 暂停/取消返回的偏移正确写入元数据；
  - XHR 响应头解析修复测试。
- **Rust（`cargo test`）**：
  - 本地测试服务器（可用项目已有 axum 依赖）验证：Range header 构造、206 追加 / 200 截断 / 416 / 错误分支；
  - 文件替换在目标存在时的行为（Windows 语义）；
  - 错误路径不 panic（无效路径、权限失败、写失败注入）；
  - 日志字段包含状态码、写入模式且不含 headers 敏感值。

### 9.4 集成场景矩阵（Mock Server / 真实服务）

| # | 场景 | 模拟方式 | 预期行为 | 关键日志/断言 |
|---|---|---|---|---|
| 1 | 正常完整下载 | Range 支持 | 完整写入并原子替换 | `decision=mode=full` → `finalize ok`；文件 hash 一致 |
| 2 | 下载中断后续传 | 首次 N 字节后断流，第二次正常 | 第二次带 `Range: bytes=N-`，返回 206，仅传剩余字节 | Server 记录第 2 次请求带 Range 且发送字节数 = 总大小 - N；`result status=206 resumed=true` |
| 3 | 服务端忽略 Range | 始终 200 | 检测 `server-ignored-range-200`，删 part 完整重下一次 | 最终文件 hash 一致；无追加损坏 |
| 4 | 远端文件变化 | 两次请求间改 ETag/内容 | 丢弃 part 完整重下 | `reason=etag-changed` / `remote-changed-restart` |
| 5 | 416 且 part 未完整 | 返回 416 | 清理重下 | `range-416-restart` |
| 6 | 416 且 part 已完整 | part = 总大小，返 416 | 校验通过后收尾 | `finalize ok` |
| 7 | 404 回退 | 新路径 404，旧路径成功 | 清理新路径 part，走 legacy | `candidate=legacy`，最终成功 |
| 8 | 元数据损坏/part 丢失 | 手动写坏 `.part.json` / 删除 part | 清理并从头下载，不抛异常 | `reason=meta-corrupt` / `part-missing` |
| 9 | 并发点击 | 同一 book 连续触发下载 | 仅一个任务执行，无并发写 part | 第二次被锁拒绝/忽略，无损坏 |
| 10 | 弱网/超时 | 慢速响应或断流 | 有限重试并续传 | `download.retry` 含 attempt/delay，最终成功 |
| 11 | 认证失败 | 401 | 返回明确错误，保留 part（可重试） | `errorCategory=auth` |
| 12 | 磁盘空间不足 | Android 低空间模拟 / Windows 写失败注入 | 返回错误、不崩溃、不损坏已有文件 | `errorCategory=disk-full/io`，`preservePart=true` |
| 13 | 大文件下载 | >100MB 文件，慢速流 | 不 OOM/ANR，进度平滑 | 峰值内存受控；仅节流进度日志 |
| 14 | 进度信息展示 | 限速下载 / 未知总大小 / 暂停 / 续传 | UI 明确显示速率、已下载、总大小（及百分比/ETA）；无控制台日志场景下也能从界面观察进度 | 界面截图/UI 断言：包含 `MB/s`、`已下载 x / y`、进度条；续传后已下载从断点继续增长；`total=0` 不显示 `NaN%` |

### 9.5 Android 11+ 稳定性验证方法

- **设备矩阵**：Android 11（API 30）与最新版本真机/模拟器，至少覆盖 11、12/13、最新版本；使用 Mock Server 与真实 WebDAV（Nextcloud/坚果云/NAS）。
- **中断/恢复操作**（可用 adb 脚本化）：
  - 断网/恢复：`adb shell cmd connectivity airplane-mode enable|disable`（或 UI 切换 Wi-Fi/数据）；
  - 切后台/锁屏：`adb shell input keyevent KEYCODE_HOME` / 锁屏操作，等待后回前台继续；
  - 强杀进程：`adb shell am force-stop <package>`（以及开发者选项“不保留活动”/系统低内存杀后台），重启后点击下载验证续传或安全重下；
  - 主动暂停/取消后再次下载。
- **崩溃与性能监控**：
  - 收集 `adb logcat -b crash`，过滤 `FATAL EXCEPTION` / `AndroidRuntime` / `ANR in`，要求 **0 崩溃、0 ANR**；
  - 期间确认进程存活（`adb shell pidof <package>`）；
  - 大文件下载前后用 `adb shell dumpsys meminfo <package>` 观察内存峰值与 JS 错误（Metro/logcat 无 `TypeError`/未捕获 Promise）；
  - 校验最终文件：`adb shell run-as <package> sha256sum <路径>`（debug 构建）或通过导出/打开验证，与源文件 SHA-256 一致；
  - 校验清理：成功后 `.downloads` 中无残留 part/meta。
- **进度展示人工/截图检查**（Android）：
  - 使用 Mock Server 限速（如 200KB/s）下载 >50MB 文件，确认书卡覆盖层持续显示百分比、进度条、`已下载 x MB / y MB`、`x.x MB/s`（及 ETA），且数字平滑更新、不闪烁、不溢出；
  - 切后台/断网暂停后显示「已暂停」与已下载大小；续传后已下载从断点继续；
  - 未知 Content-Length 场景不出现 `NaN%`，显示已下载与速率。
- **专项稳定性用例**：
  - 进程被杀后重启、损坏 `.part.json`、part 大小与元数据不一致、目录创建失败、只剩少量存储空间、重复快速点击、下载过程中修改远端文件。
  - 运行多轮（如 20 次）中断-恢复循环，无累积异常与文件损坏。

### 9.6 Windows 验证方法

- Rust 单元测试 + 本地测试服务器分支覆盖（见 9.3）。
- 手工/自动 E2E：
  - Mock Server 下载中断（断网/杀应用进程）后重启应用重试，检查服务端收到 `Range` 且最终 SHA-256 一致（PowerShell `Get-FileHash`）；
  - 服务端返回 200 时确认 `.part` 被截断重建而非追加；
  - 目标文件被其他程序占用/替换失败：返回错误、旧文件保留、part 保留；
  - 磁盘不足（受控分区/写失败注入）不 panic；
  - 观察 stderr 无 Rust panic 信息，日志包含状态与写入模式；
  - 界面验证书卡下载覆盖层展示速率、已下载、总大小、百分比/进度条（限速 Mock Server），暂停/续传后数据正确。

### 9.7 回归与通过标准

- 自动化：`pnpm test`（core）、`pnpm --filter @readany/app-expo test`、`pnpm --filter @readany/cli test`、`cargo test`（`packages/app/src-tauri`）、`pnpm lint` 全部通过。
- 回归冒烟：桌面常规下载、S3/LAN 同步下载、`syncFiles` 全量同步、书库打开书籍正常；iOS/macOS/Linux 仅确认走旧路径不启用新能力。
- 通过标准：
  - 9.4 场景矩阵全部符合预期；
  - Android 11+ 测试 **零崩溃、零 ANR、零数据损坏**；
  - Windows 测试无 panic、最终文件校验一致；
  - 日志可还原续传决策且无敏感信息泄露；
  - part/meta 清理与过期清理验证通过。

---

## 10. 实施里程碑

| 阶段 | 内容 | 产出 |
|---|---|---|
| M0 | 接口类型定义、XHR 响应头修复、元数据结构、日志事件/Logger 抽象、Mock WebDAV Server 测试基座与 core 单测骨架 | 可测试、可观测的基础契约 |
| M1 | Android 11+ 平台层可续传下载（offset/resumeData、206/200/416 分支、暂停恢复、错误捕获与稳定性兜底） | Android 平台能力就绪 |
| M2 | Windows Rust 可续传下载命令 + 日志 + TauriPlatformService 适配 | Windows 平台能力就绪 |
| M3 | WebDAV stat / Range 探测、WebDavBackend 可续传方法 | WebDAV 协议能力就绪 |
| M4 | Core `downloadRemoteFileToPath` / `downloadBookFile` 状态机重构（part、元数据、校验、重试、锁、清理、全程日志打点、进度/速率跟踪器） | 端到端续传 |
| M5 | Android / Windows UI 状态（下载中展示速率/已下载/总大小/百分比/进度条/ETA，暂停/继续/取消/错误提示）、后台与断网处理、feature flag | 用户可用 |
| M6 | 场景矩阵自动化 + Android 11+ 真机稳定性/崩溃验证 + Windows 验证 + 日志脱敏检查 + 回归检查 | 验收通过 |
| M7（可选） | WebDAV 导入浏览器改流式可续传 | 能力扩展 |

---

## 11. 风险与控制

| 风险 | 影响 | 控制措施 |
|---|---|---|
| WebDAV 服务端 Range 支持不一致 | 续传失败或返回 200 | 先探测后使用；不支持自动回退完整下载 |
| Android 原生在服务端返回 200 时追加写入 | 文件损坏 | 检测状态码、清理 part 并重下；最终大小校验 |
| Android 进程被杀 / 切后台 / 断网 | 状态丢失或任务异常 | 状态全部落盘、监听前后台/网络主动暂停、重启后校验重建 |
| Android 大文件内存/性能问题 | OOM/ANR | 原生流式写盘、不缓存整文件、进度节流 |
| 元数据/part 损坏或半写 | 续传错误 | 原子写元数据、解析失败即清理重建、偏移与实际文件大小校验 |
| Windows rename 目标已存在失败 | 收尾失败/文件损坏 | 同目录替换策略、失败保留 part 与旧文件 |
| Rust panic | 应用崩溃 | 全链路返回 `Result`，禁止 `unwrap`/`expect` |
| 依赖 `expo-file-system/legacy` | 未来 API 移除风险 | 封装在平台层内部，与 core 解耦 |
| 磁盘空间不足 / 清理不彻底 | 写入失败或占用空间 | 下载前检查可用空间、过期 part 清理、成功即清理 |
| 速率/进度高频更新导致 UI 卡顿或闪烁 | Android 掉帧/ANR、体验差 | 滑动窗口平滑速率、进度回调节流、固定宽度数字、避免整列表重渲染 |
| 总大小未知或续传后进度计算错误 | 显示 NaN/错误百分比 | total 未知时隐藏百分比/ETA；已下载按绝对偏移计算；格式化函数兜底钳制 |

---

## 12. 明确不做（Out of Scope）

- 不做 iOS 断点续传（不引入 iOS `NSURLSession` resumeData 相关逻辑与验证）。
- 不做 macOS 断点续传适配与验证。
- 不保证 Linux/Web 的续传能力。
- 不在本次改造 S3 / LAN 后端的断点续传。
- 不改变远端同步协议、书籍存储布局和上传逻辑。
