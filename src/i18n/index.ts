/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as vscode from 'vscode';

export enum Language {
    ZH_CN = 'zh-cn',
    ZH_TW = 'zh-tw',
    EN_US = 'en-us'
}

export interface I18nKeys {

    'common.confirm': string;
    'common.cancel': string;

    'reset.confirmTitle': string;
    'reset.confirmMessage': string;
    'reset.confirmButton': string;
    'reset.cancelButton': string;
    'reset.progress.title': string;
    'reset.progress.clearing': string;
    'reset.progress.loading': string;
    'reset.progress.complete': string;
    'reset.success': string;
    'reset.failed': string;

    'discard.confirmTitle': string;
    'discard.confirmMessage': string;
    'discard.success': string;
    'discard.failed': string;

    'save.success': string;
    'save.failed': string;

    'init.failed.notFound': string;
    'init.failed.parse': string;

    'close.unsavedTitle': string;
    'close.unsavedMessage': string;
    'close.saveButton': string;
    'close.noSaveButton': string;
    'close.saveSuccess': string;
    'close.saveFailed': string;
    'close.retryMessage': string;
    'close.retryButton': string;

    'open.blockedByUnsaved': string;
    'reload.blockedByUnsaved': string;
    'reload.noPanel': string;

    'command.error.fileNotInWorkspace': string;
    'command.error.noWorkspace': string;
    'command.error.noEditor': string;
    'command.error.saveDefconfigFailed': string;
    'config.uiThemeChanged': string;
    'panel.updateDisplayFailed': string;
    'sdk.espIdf.selectFolderButton': string;
    'sdk.espIdf.selectFolderLabel': string;
    'sdk.espIdf.notReadyMessage': string;
    'sdk.espIdf.invalidRoot': string;
    'sdk.rtThread.selectFolderButton': string;
    'sdk.rtThread.selectFolderLabel': string;
    'sdk.rtThread.notReady': string;
    'sdk.rtThread.invalidRoot': string;
    'sdk.zephyr.selectFolderButton': string;
    'sdk.zephyr.selectFolderLabel': string;
    'sdk.zephyr.notReadyMessage': string;
    'sdk.zephyr.invalidRoot': string;
}

const zhCN: I18nKeys = {
    'common.confirm': '确定',
    'common.cancel': '取消',

    'reset.confirmTitle': '确认重置配置',
    'reset.confirmMessage': '您确定要将所有配置重置为 Kconfig 默认值吗？这将删除当前的 .config 文件并恢复所有配置项到默认状态。此操作无法撤销。',
    'reset.confirmButton': '确认重置',
    'reset.cancelButton': '取消',
    'reset.progress.title': '正在重置配置',
    'reset.progress.clearing': '删除配置文件并恢复默认值',
    'reset.progress.loading': '重新加载配置',
    'reset.progress.complete': '重置完成',
    'reset.success': '配置已成功重置为默认值',
    'reset.failed': '重置失败',

    'discard.confirmTitle': '确认丢弃更改',
    'discard.confirmMessage': '您确定要丢弃所有未保存的更改吗？此操作无法撤销。',
    'discard.success': '已成功丢弃所有未保存的更改',
    'discard.failed': '丢弃更改失败',

    'save.success': '配置已成功保存',
    'save.failed': '保存配置失败',

    'init.failed.notFound': '未找到 Kconfig 文件，可视化编辑器无法启动。请在工作区根目录放置 Kconfig 文件，或右键具体的 Kconfig 文件打开。',
    'init.failed.parse': 'Kconfig 解析失败，可视化编辑器无法启动',

    'close.unsavedTitle': '未保存的更改',
    'close.unsavedMessage': '配置编辑器中有未保存的更改，是否要在关闭前保存？',
    'close.saveButton': '是',
    'close.noSaveButton': '否',
    'close.saveSuccess': '配置已保存',
    'close.saveFailed': '保存失败，更改未写入磁盘，将继续关闭',
    'close.retryMessage': '保存配置失败。是否重试？选择「取消」将放弃本次更改并继续关闭。',
    'close.retryButton': '重试保存',

    'open.blockedByUnsaved': '当前的 Kconfig 可视化编辑器有未保存的更改，因此没有为新目标打开编辑器。请先保存或丢弃这些更改，然后再打开另一个 Kconfig。',
    'reload.blockedByUnsaved': '当前的 Kconfig 可视化编辑器有未保存的更改，因此没有从磁盘重新加载。请先保存或丢弃这些更改，然后再重试。',
    'reload.noPanel': '当前没有打开的 Kconfig 可视化编辑器，无需重新加载。',

    'command.error.fileNotInWorkspace': '所选文件不在任何工作区文件夹中。',
    'command.error.noWorkspace': '请先打开一个工作区文件夹。',
    'command.error.noEditor': '请先打开 Kconfig 可视化编辑器。',
    'command.error.saveDefconfigFailed': '保存 defconfig 失败',
    'config.uiThemeChanged': 'Kconfig 界面主题已更改。请重新打开 Kconfig 可视化编辑器使其生效。',
    'panel.updateDisplayFailed': '更新配置显示失败。',
    'sdk.espIdf.selectFolderButton': '选择 ESP-IDF 目录',
    'sdk.espIdf.selectFolderLabel': '选择 ESP-IDF 根目录',
    'sdk.espIdf.notReadyMessage': '[Kconfig Visual Editor] 检测到 ESP-IDF 工程，但未能定位 ESP-IDF 根目录。请设置 kconfig.espIdf.idfPath、选择 ESP-IDF 根目录，或运行一次 idf.py reconfigure。',
    'sdk.espIdf.invalidRoot': '所选目录不是有效的 ESP-IDF 根目录（需包含 Kconfig、components/ 与 tools/cmake/project.cmake）',
    'sdk.rtThread.selectFolderButton': '选择 RT-Thread 目录',
    'sdk.rtThread.selectFolderLabel': '选择 RT-Thread 主仓库根目录',
    'sdk.rtThread.notReady': '[Kconfig Visual Editor] 检测到 RT-Thread 工程引用了外部 SDK，但未能定位 RT-Thread 主仓库目录。',
    'sdk.rtThread.invalidRoot': '所选目录不是有效的 RT-Thread 根目录（需包含 Kconfig 与 tools/env_utility.py）',
    'sdk.zephyr.selectFolderButton': '选择 Zephyr 目录',
    'sdk.zephyr.selectFolderLabel': '选择 ZEPHYR_BASE 根目录',
    'sdk.zephyr.notReadyMessage': '[Kconfig Visual Editor] 检测到 Zephyr 工程但缺少构建产物（需要 build/build.ninja 或 build/CMakeCache.txt）。请先完成一次构建（如 west build），或设置 kconfig.zephyr.zephyrBase / 选择 Zephyr 根目录。',
    'sdk.zephyr.invalidRoot': '所选目录不是有效的 Zephyr 根目录（需包含 Kconfig、Kconfig.zephyr 与 kernel/）'
};

const enUS: I18nKeys = {
    'common.confirm': 'Confirm',
    'common.cancel': 'Cancel',

    'reset.confirmTitle': 'Confirm Reset Configuration',
    'reset.confirmMessage': 'Are you sure you want to reset all configurations to Kconfig default values? This will delete the current .config file and restore all configuration items to their default state. This action cannot be undone.',
    'reset.confirmButton': 'Confirm Reset',
    'reset.cancelButton': 'Cancel',
    'reset.progress.title': 'Resetting Configuration',
    'reset.progress.clearing': 'Deleting configuration file and restoring defaults',
    'reset.progress.loading': 'Reloading configuration',
    'reset.progress.complete': 'Reset Complete',
    'reset.success': 'Configuration successfully reset to default values',
    'reset.failed': 'Reset Failed',

    'discard.confirmTitle': 'Confirm Discard Changes',
    'discard.confirmMessage': 'Are you sure you want to discard all unsaved changes? This action cannot be undone.',
    'discard.success': 'Successfully discarded all unsaved changes',
    'discard.failed': 'Failed to discard changes',

    'save.success': 'Configuration saved successfully',
    'save.failed': 'Failed to save configuration',

    'init.failed.notFound': 'No Kconfig file was found; the visual editor cannot start. Place a Kconfig file at the workspace root, or right-click a specific Kconfig file to open the editor.',
    'init.failed.parse': 'Failed to parse the Kconfig file; the visual editor cannot start',

    'close.unsavedTitle': 'Unsaved Changes',
    'close.unsavedMessage': 'There are unsaved changes in the configuration editor. Do you want to save before closing?',
    'close.saveButton': 'Yes',
    'close.noSaveButton': 'No',
    'close.saveSuccess': 'Configuration saved',
    'close.saveFailed': 'Save failed, changes were not written to disk; closing anyway',
    'close.retryMessage': 'Failed to save the configuration. Retry? Choosing Cancel discards these changes and continues closing.',
    'close.retryButton': 'Retry save',

    'open.blockedByUnsaved': 'The current Kconfig visual editor has unsaved changes, so the editor was not opened for the new target. Save or discard those changes first, then open the other Kconfig.',
    'reload.blockedByUnsaved': 'The current Kconfig visual editor has unsaved changes, so it was not reloaded from disk. Save or discard those changes first, then try again.',
    'reload.noPanel': 'No Kconfig visual editor is open, so there is nothing to reload.',

    'command.error.fileNotInWorkspace': 'The selected file is not in a workspace folder.',
    'command.error.noWorkspace': 'Please open a workspace folder first.',
    'command.error.noEditor': 'Please open the Kconfig visual editor first.',
    'command.error.saveDefconfigFailed': 'Failed to save defconfig',
    'config.uiThemeChanged': 'Kconfig UI theme changed. Reopen the Kconfig visual editor for it to take effect.',
    'panel.updateDisplayFailed': 'Failed to update configuration display.',
    'sdk.espIdf.selectFolderButton': 'Select ESP-IDF Folder',
    'sdk.espIdf.selectFolderLabel': 'Select ESP-IDF Root Directory',
    'sdk.espIdf.notReadyMessage': '[Kconfig Visual Editor] ESP-IDF project detected, but IDF_PATH could not be resolved. Set kconfig.espIdf.idfPath, select the ESP-IDF root folder, or run idf.py reconfigure.',
    'sdk.espIdf.invalidRoot': 'The selected folder is not a valid ESP-IDF root directory (must contain Kconfig, components/, and tools/cmake/project.cmake)',
    'sdk.rtThread.selectFolderButton': 'Select RT-Thread Folder',
    'sdk.rtThread.selectFolderLabel': 'Select RT-Thread Root Directory',
    'sdk.rtThread.notReady': '[Kconfig Visual Editor] Detected an RT-Thread project referencing an external SDK, but the RT-Thread root directory could not be resolved.',
    'sdk.rtThread.invalidRoot': 'The selected folder is not a valid RT-Thread root directory (must contain Kconfig and tools/env_utility.py)',
    'sdk.zephyr.selectFolderButton': 'Select Zephyr Folder',
    'sdk.zephyr.selectFolderLabel': 'Select ZEPHYR_BASE Root Directory',
    'sdk.zephyr.notReadyMessage': '[Kconfig Visual Editor] Zephyr project detected, but build artifacts are missing (build/build.ninja or build/CMakeCache.txt). Run a build (e.g. west build) first, or set kconfig.zephyr.zephyrBase / select the Zephyr root folder.',
    'sdk.zephyr.invalidRoot': 'The selected folder is not a valid Zephyr root directory (must contain Kconfig, Kconfig.zephyr, and kernel/)'
};

const zhTW: I18nKeys = {
    'common.confirm': '確定',
    'common.cancel': '取消',

    'reset.confirmTitle': '確認重置配置',
    'reset.confirmMessage': '您確定要將所有配置重置為 Kconfig 預設值嗎？這將刪除當前的 .config 檔案並還原所有配置項到預設狀態。此操作無法復原。',
    'reset.confirmButton': '確認重置',
    'reset.cancelButton': '取消',
    'reset.progress.title': '正在重置配置',
    'reset.progress.clearing': '刪除設定檔並還原預設值',
    'reset.progress.loading': '重新載入配置',
    'reset.progress.complete': '重置完成',
    'reset.success': '配置已成功重置為預設值',
    'reset.failed': '重置失敗',

    'discard.confirmTitle': '確認捨棄變更',
    'discard.confirmMessage': '您確定要捨棄所有未儲存的變更嗎？此操作無法復原。',
    'discard.success': '已成功捨棄所有未儲存的變更',
    'discard.failed': '捨棄變更失敗',

    'save.success': '配置已成功儲存',
    'save.failed': '儲存配置失敗',

    'init.failed.notFound': '未找到 Kconfig 檔案，視覺化編輯器無法啟動。請在工作區根目錄放置 Kconfig 檔案，或右鍵具體的 Kconfig 檔案開啟。',
    'init.failed.parse': 'Kconfig 解析失敗，視覺化編輯器無法啟動',

    'close.unsavedTitle': '未儲存的變更',
    'close.unsavedMessage': '配置編輯器中有未儲存的變更，是否要在關閉前儲存？',
    'close.saveButton': '是',
    'close.noSaveButton': '否',
    'close.saveSuccess': '配置已儲存',
    'close.saveFailed': '儲存失敗，變更未寫入磁碟，將繼續關閉',
    'close.retryMessage': '儲存配置失敗。是否重試？選擇「取消」將放棄本次變更並繼續關閉。',
    'close.retryButton': '重試儲存',

    'open.blockedByUnsaved': '目前的 Kconfig 視覺化編輯器有未儲存的變更，因此沒有為新目標開啟編輯器。請先儲存或捨棄這些變更，然後再開啟另一個 Kconfig。',
    'reload.blockedByUnsaved': '目前的 Kconfig 視覺化編輯器有未儲存的變更，因此沒有從磁碟重新載入。請先儲存或捨棄這些變更，然後再重試。',
    'reload.noPanel': '目前沒有開啟的 Kconfig 視覺化編輯器，無需重新載入。',

    'command.error.fileNotInWorkspace': '所選檔案不在任何工作區資料夾中。',
    'command.error.noWorkspace': '請先開啟一個工作區資料夾。',
    'command.error.noEditor': '請先開啟 Kconfig 視覺化編輯器。',
    'command.error.saveDefconfigFailed': '儲存 defconfig 失敗',
    'config.uiThemeChanged': 'Kconfig 介面主題已變更。請重新開啟 Kconfig 視覺化編輯器使其生效。',
    'panel.updateDisplayFailed': '更新配置顯示失敗。',
    'sdk.espIdf.selectFolderButton': '選擇 ESP-IDF 目錄',
    'sdk.espIdf.selectFolderLabel': '選擇 ESP-IDF 根目錄',
    'sdk.espIdf.notReadyMessage': '[Kconfig Visual Editor] 偵測到 ESP-IDF 專案，但未能定位 ESP-IDF 根目錄。請設定 kconfig.espIdf.idfPath、選擇 ESP-IDF 根目錄，或執行一次 idf.py reconfigure。',
    'sdk.espIdf.invalidRoot': '所選目錄不是有效的 ESP-IDF 根目錄（需包含 Kconfig、components/ 與 tools/cmake/project.cmake）',
    'sdk.rtThread.selectFolderButton': '選擇 RT-Thread 目錄',
    'sdk.rtThread.selectFolderLabel': '選擇 RT-Thread 主倉庫根目錄',
    'sdk.rtThread.notReady': '[Kconfig Visual Editor] 偵測到 RT-Thread 專案引用了外部 SDK，但未能定位 RT-Thread 主倉庫目錄。',
    'sdk.rtThread.invalidRoot': '所選目錄不是有效的 RT-Thread 根目錄（需包含 Kconfig 與 tools/env_utility.py）',
    'sdk.zephyr.selectFolderButton': '選擇 Zephyr 目錄',
    'sdk.zephyr.selectFolderLabel': '選擇 ZEPHYR_BASE 根目錄',
    'sdk.zephyr.notReadyMessage': '[Kconfig Visual Editor] 偵測到 Zephyr 專案但缺少建置產物（需要 build/build.ninja 或 build/CMakeCache.txt）。請先完成一次建置（如 west build），或設定 kconfig.zephyr.zephyrBase / 選擇 Zephyr 根目錄。',
    'sdk.zephyr.invalidRoot': '所選目錄不是有效的 Zephyr 根目錄（需包含 Kconfig、Kconfig.zephyr 與 kernel/）'
};

const languagePacks: Record<Language, I18nKeys> = {
    [Language.ZH_CN]: zhCN,
    [Language.ZH_TW]: zhTW,
    [Language.EN_US]: enUS
};

export function getCurrentLanguage(): Language {
    const locale = vscode.env.language.toLowerCase();
    if (locale.startsWith('zh-tw') || locale.startsWith('zh-hant')) {
        return Language.ZH_TW;
    }
    if (locale.startsWith('zh')) {
        return Language.ZH_CN;
    }
    return Language.EN_US;
}

export function t(key: keyof I18nKeys): string {
    const currentLanguage = getCurrentLanguage();
    const languagePack = languagePacks[currentLanguage];
    return languagePack[key] || key;
}

export default t;