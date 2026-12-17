/**
 * Desktop API Interface Definition
 *
 * Defines the shape of the window.desktop object exposed via contextBridge.
 * This interface is used by preload.ts to type the exposed API.
 */

import type {
  DesktopActionResult,
  DesktopPlatformCapabilities,
  DesktopUpdateCheckResult,
  DesktopUpdateEvent,
  DesktopUpdateState,
  AutoStartStatus,
  ChangeDetectionResult,
} from './contracts.js';

export interface DesktopAPI {
  /** Write-only clipboard; restricted to the main window's main frame. */
  writeClipboardText: (text: string) => Promise<void>;
  /**
   * Get API headers for authenticated requests to embedded server
   * @returns Promise resolving to headers object with X-Desktop-Token
   */
  getApiHeaders: () => Promise<{ 'X-Desktop-Token': string }>;

  /**
   * Get current status of embedded server
   * @returns Promise resolving to server status with running flag and port
   */
  getServerStatus: () => Promise<{ running: boolean; port: number | null }>;

  /**
   * 平台能力与真实应用版本（打包状态、更新支持、GitHub 发布页地址等）。
   * 2026-09 新增：渲染层「关于与更新」卡片据此渲染降级文案与发布页入口。
   */
  getPlatformCapabilities: () => Promise<DesktopPlatformCapabilities>;

  /**
   * Update operations namespace
   */
  update: {
    /**
     * Get current update state
     */
    getState: () => Promise<DesktopUpdateState>;

    /**
     * Check for available updates. The renderer subscribes via onEvent to
     * observe state transitions; the returned check result carries the
     * authoritative post-check state (phase available / up-to-date / error).
     */
    check: () => Promise<DesktopUpdateCheckResult>;

    /**
     * Download available update
     */
    download: () => Promise<DesktopActionResult>;

    /**
     * Install downloaded update and restart application
     */
    installAndRestart: () => Promise<DesktopActionResult>;

    /**
     * Subscribe to update events (progress, state changes)
     * @param callback - Function to call when update event occurs
     * @returns Unsubscribe function
     */
    onEvent: (callback: (event: DesktopUpdateEvent) => void) => () => void;
  };

  /**
   * Open application data directory in system file manager
   */
  openDataDirectory: () => Promise<DesktopActionResult>;

  /**
   * F2 Agent Workspace: native directory picker (design §9.4).
   * Resolves to the chosen absolute path, or null when the user cancels.
   * Path validity is validated server-side only (§7.3).
   */
  selectDirectory: () => Promise<string | null>;
  /** Native path pickers for a self-contained standard KB bundle. */
  chooseKbExportPath: (suggestedName: string) => Promise<string | null>;
  chooseKbImportPath: () => Promise<string | null>;

  /**
   * Open application configuration file in default editor
   */
  openConfigFile: () => Promise<DesktopActionResult>;

  /**
   * Open an external URL in the default browser.
   * Only http:/https: URLs are accepted; other protocols are rejected.
   */
  openExternal: (url: string) => Promise<DesktopActionResult>;
  openPresentation?: (objToken: string) => Promise<DesktopActionResult>;

  /** 在系统文件管理器中定位并选中文件（绝对路径；父目录则直接打开）。 */
  revealInFolder: (absolutePath: string) => Promise<DesktopActionResult>;

  /** 界面缩放（zoomLevel，夹在 -3..3）；高分屏文本模糊时微调。 */
  setZoomLevel: (level: number) => void;
  getZoomLevel: () => number;

  /**
   * Auto-start operations namespace (M4)
   */
  autoStart: {
    /**
     * Get current auto-start status
     */
    getStatus: () => Promise<AutoStartStatus>;

    /**
     * Enable or disable auto-start
     * @param enabled - Whether to enable auto-start on OS login
     */
    setEnabled: (enabled: boolean) => Promise<DesktopActionResult>;
  };

  /**
   * Change notification operations namespace (M4)
   */
  changeNotification: {
    /**
     * Start polling for changes
     * @param pollIntervalMinutes - Polling interval in minutes (default: 30)
     */
    start: (pollIntervalMinutes?: number) => Promise<DesktopActionResult>;

    /**
     * Stop polling for changes
     */
    stop: () => Promise<DesktopActionResult>;

    /**
     * Manually trigger a change detection check
     */
    manualCheck: () => Promise<ChangeDetectionResult>;
    /** 自动检测完成后通知界面刷新本地树与差异。 */
    onChecked: (callback: () => void) => () => void;
  };
}
