export type {
  IPlatformService,
  IDatabase,
  IWebSocket,
  FetchOptions,
  FileTransferOptions,
  FilePickerOptions,
  WebSocketOptions,
  UpdateInfo,
  ResumableDownloadOptions,
  ResumableDownloadResult,
  UploadFileRangeOptions,
  UploadFileRangeResult,
  RemoteFileMetadata,
  DownloadInterruptKind,
  DownloadInterruptSignal,
} from "./platform";
export { setPlatformService, getPlatformService, waitForPlatformService } from "./platform";
