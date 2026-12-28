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

export enum Language {
    ZH_CN = 'zh-cn',
    ZH_TW = 'zh-tw',
    EN_US = 'en-us'
}

export interface FrontendI18nKeys {

    'common.confirm': string;
    'common.cancel': string;

    'reset.confirmTitle': string;
    'reset.confirmMessage': string;

    'discard.confirmTitle': string;
    'discard.confirmMessage': string;

    'toolbar.save': string;
    'toolbar.discard': string;
    'toolbar.reset': string;
    'toolbar.expandAll': string;
    'toolbar.collapseAll': string;
    'toolbar.closeAllHelp': string;

    'menu.expand': string;
    'menu.collapse': string;

    'config.readonlyDefault': string;

    'init.failed.title': string;
    'init.failed.notFound': string;
    'init.failed.noResponse': string;
    'init.failed.parse': string;

    'init.chunksIncomplete': string;
}

const zhCN: FrontendI18nKeys = {
    'common.confirm': '确定',
    'common.cancel': '取消',

    'reset.confirmTitle': '确认重置配置',
    'reset.confirmMessage': '您确定要将所有配置重置为 Kconfig 默认值吗？这将删除当前的 .config 文件并恢复所有配置项到默认状态。此操作无法撤销。',

    'discard.confirmTitle': '确认丢弃更改',
    'discard.confirmMessage': '您确定要丢弃所有未保存的更改吗？此操作无法撤销。',

    'toolbar.save': '保存',
    'toolbar.discard': '丢弃',
    'toolbar.reset': '重置',
    'toolbar.expandAll': '展开所有菜单',
    'toolbar.collapseAll': '折叠所有菜单',
    'toolbar.closeAllHelp': '关闭所有帮助信息',

    'menu.expand': '展开',
    'menu.collapse': '折叠',

    'config.readonlyDefault': '此选项已被自动选择',

    'init.failed.title': '初始化失败',
    'init.failed.notFound': '未找到 Kconfig 文件。请确认工作区根目录下存在 Kconfig 文件，或右键某个 Kconfig 文件通过菜单打开可视化编辑器。',
    'init.failed.noResponse': '后端未响应初始化请求，最常见的原因是未找到 Kconfig 文件。请确认工作区根目录下存在 Kconfig 文件。',
    'init.failed.parse': '解析 Kconfig 时发生错误。',

    'init.chunksIncomplete': '部分初始配置数据块丢失，菜单树可能不完整；建议重新打开面板。',
};

const zhTW: FrontendI18nKeys = {
    'common.confirm': '確定',
    'common.cancel': '取消',

    'reset.confirmTitle': '確認重置配置',
    'reset.confirmMessage': '您確定要將所有配置重置為 Kconfig 預設值嗎？這將刪除當前的 .config 檔案並還原所有配置項到預設狀態。此操作無法復原。',

    'discard.confirmTitle': '確認捨棄變更',
    'discard.confirmMessage': '您確定要捨棄所有未儲存的變更嗎？此操作無法復原。',

    'toolbar.save': '儲存',
    'toolbar.discard': '捨棄',
    'toolbar.reset': '重設',
    'toolbar.expandAll': '展開所有選單',
    'toolbar.collapseAll': '摺疊所有選單',
    'toolbar.closeAllHelp': '關閉所有說明資訊',

    'menu.expand': '展開',
    'menu.collapse': '摺疊',

    'config.readonlyDefault': '此選項已被自動選擇',

    'init.failed.title': '初始化失敗',
    'init.failed.notFound': '未找到 Kconfig 檔案。請確認工作區根目錄下存在 Kconfig 檔案，或右鍵某個 Kconfig 檔案透過選單開啟視覺化編輯器。',
    'init.failed.noResponse': '後端未回應初始化請求，最常見的原因是未找到 Kconfig 檔案。請確認工作區根目錄下存在 Kconfig 檔案。',
    'init.failed.parse': '解析 Kconfig 時發生錯誤。',

    'init.chunksIncomplete': '部分初始配置資料塊丟失，選單樹可能不完整；建議重新開啟面板。',
};

const enUS: FrontendI18nKeys = {
    'common.confirm': 'Confirm',
    'common.cancel': 'Cancel',

    'reset.confirmTitle': 'Confirm Reset Configuration',
    'reset.confirmMessage': 'Are you sure you want to reset all configurations to Kconfig default values? This will delete the current .config file and restore all configuration items to their default state. This action cannot be undone.',

    'discard.confirmTitle': 'Confirm Discard Changes',
    'discard.confirmMessage': 'Are you sure you want to discard all unsaved changes? This action cannot be undone.',

    'toolbar.save': 'Save',
    'toolbar.discard': 'Discard',
    'toolbar.reset': 'Reset',
    'toolbar.expandAll': 'Expand All Menus',
    'toolbar.collapseAll': 'Collapse All Menus',
    'toolbar.closeAllHelp': 'Close All Help',

    'menu.expand': 'Expand',
    'menu.collapse': 'Collapse',

    'config.readonlyDefault': 'This option has been automatically selected',

    'init.failed.title': 'Initialization Failed',
    'init.failed.notFound': 'No Kconfig file was found. Make sure a Kconfig file exists at the workspace root, or right-click a Kconfig file and open the visual editor from the menu.',
    'init.failed.noResponse': 'The backend never answered the initialization request; the most common cause is a missing Kconfig file. Make sure a Kconfig file exists at the workspace root.',
    'init.failed.parse': 'An error occurred while parsing the Kconfig file.',

    'init.chunksIncomplete': 'Some initial configuration chunks were lost; the menu tree may be incomplete. Reopen the panel to reload.',
};

const languagePacks: Record<Language, FrontendI18nKeys> = {
    [Language.ZH_CN]: zhCN,
    [Language.ZH_TW]: zhTW,
    [Language.EN_US]: enUS
};

function resolveChineseVariant(locale: string): Language {
    return locale.startsWith('zh-tw') || locale.startsWith('zh-hant')
        ? Language.ZH_TW
        : Language.ZH_CN;
}

export function getCurrentLanguage(): Language {
    const injected = typeof window !== 'undefined'
        ? String((window as unknown as { __KCONFIG_LANG__?: string }).__KCONFIG_LANG__ || '').toLowerCase()
        : '';
    if (injected) {
        return injected.startsWith('zh') ? resolveChineseVariant(injected) : Language.EN_US;
    }
    const browserLanguage = (typeof navigator !== 'undefined' && navigator.language
        ? navigator.language
        : 'en').toLowerCase();
    if (browserLanguage.startsWith('zh')) {
        return resolveChineseVariant(browserLanguage);
    }
    return Language.EN_US;
}

export function t(key: keyof FrontendI18nKeys): string {
    const currentLanguage = getCurrentLanguage();
    const languagePack = languagePacks[currentLanguage];
    return languagePack[key] || key;
}

export function describeInitFailure(reason: string, detail: string): string {
    switch (reason) {
        case "kconfig_not_found":
            return t("init.failed.notFound");
        case "backend_no_response":
            return t("init.failed.noResponse");
        default:
            return detail ? `${t("init.failed.parse")}: ${detail}` : t("init.failed.parse");
    }
}

export default t;
