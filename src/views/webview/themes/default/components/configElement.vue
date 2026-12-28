<!--
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

<script setup lang="ts">
import { Menu } from "../../../../../menuconfig/Menu";
import { useMenuconfigStore } from "../../../store";
import SelectDropdown from "./SelectDropdown.vue";
import Checkbox from "./checkbox.vue";
import NumberInput from "./NumberInput.vue";
import StringInput from "./StringInput.vue";
import HexInput from "./HexInput.vue";
import TristateToggle from "./TristateToggle.vue";
import ConfigHelpSection from "./ConfigHelpSection.vue";
import { IconQuestion } from "@iconify-prerendered/vue-codicon";
import { onMounted, ref, computed, watch } from "vue";
import { storeToRefs } from "pinia";
import { t } from "../../../i18n";
import {
  isMainMenuNode,
  getInitialCollapsedState as computeInitialCollapsedState,
  computeToggleCollapse,
  isMenuconfigValueEnabled,
} from "../../shared/collapseState";
import { isSearchActive as isSearchKeywordActive } from "../../shared/searchKeyword";

const props = withDefaults(
  defineProps<{
    config: Menu;
    hasVisibleChildren?: boolean;
  }>(),
  {
    hasVisibleChildren: undefined,
  }
);
const store = useMenuconfigStore();
const { closeAllHelpTimestamp } = storeToRefs(store);
const isCommentHelpVisible = ref(false);

function toggleCommentHelp() {
  isCommentHelpVisible.value = !isCommentHelpVisible.value;
  if (isCommentHelpVisible.value) {
    store.requestMenuDetail(props.config.id);
  }
}

watch(closeAllHelpTimestamp, () => {
  if (isCommentHelpVisible.value) {
    isCommentHelpVisible.value = false;
  }
});

const isSearchActive = computed(() => isSearchKeywordActive(store.searchString));

const elementRef = ref<HTMLElement | null>(null);

const isMainMenu = computed(() => isMainMenuNode(props.config));

const hasVisibleChildren = computed(() => {
  if (typeof props.hasVisibleChildren === "boolean") {
    return props.hasVisibleChildren;
  }
  return Boolean(
    props.config.children &&
      props.config.children.some(
        (child: Menu & { isContainerVisible?: boolean }) =>
          child.isVisible !== false || child.isContainerVisible === true
      )
  );
});

const canToggle = computed(() => !isMainMenu.value && hasVisibleChildren.value);

const isCollapsed = ref(computeInitialCollapsedState(props.config));

watch(
  () => props.config.isCollapsed,
  (newValue) => {
    if (typeof newValue === 'boolean' && newValue !== isCollapsed.value) {
      isCollapsed.value = newValue;
    }
  }
);

onMounted(() => { /* intentionally empty */

});

function onChange(e: any) {
  if (props.config.isReadonly) {
    return;
  }

  store.setMenuValueById(props.config.id, e);

  if (props.config.isMenuconfig) {
    const newCollapsedState = !isMenuconfigValueEnabled(e);
    isCollapsed.value = newCollapsedState;
    store.setMenuCollapseById(props.config.id, newCollapsedState);
  }

  const updatedConfig = {
    ...props.config,
    value: e,
    lastModified: Date.now()
  };

  store.sendNewValue(updatedConfig);
}

function toggleCollapse() {

  if (isSearchActive.value || !canToggle.value) {
    return;
  }

  const result = computeToggleCollapse(props.config, isCollapsed.value);
  if (!result.changed) {
    return;
  }

  isCollapsed.value = result.collapsed;
  store.setMenuCollapseById(props.config.id, result.collapsed);
}
</script>

<template>
  <div
    ref="elementRef"
    v-if="props.config.isVisible !== false || props.config.isContainerVisible"
    :class="{ 'config-el': props.config.type !== 'menu' }"
    :data-symbol="props.config.name || undefined"
  >
    <SelectDropdown
      v-if="props.config.type === 'choice' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <Checkbox
      v-if="props.config.type === 'bool' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <TristateToggle
      v-if="props.config.type === 'tristate' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <NumberInput
      v-if="props.config.type === 'int' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <StringInput
      v-if="props.config.type === 'string' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <HexInput
      v-if="props.config.type === 'hex' && props.config.isVisible"
      :config="props.config"
      @change="onChange"
    />
    <div
      v-if="props.config.type === 'comment' && props.config.isVisible"
      class="comment-row"
    >
      <div class="comment-content">
        <span class="comment-stars">***</span>
        <p class="comment-text">{{ props.config.title || props.config.prompt }}</p>
        <span class="comment-stars">***</span>
        <div class="info-icon comment-help-icon" @click="toggleCommentHelp">
          <IconQuestion />
        </div>
      </div>
      <ConfigHelpSection v-show="isCommentHelpVisible" :config="props.config" :show-value="false" />
    </div>
    <div
      v-if="props.config.type === 'menu' && (props.config.isVisible || props.config.isContainerVisible)"
      :id="props.config.id"
      class="submenu"
    >
      <div class="menu-header">
        <div class="collapse-slot">

          <button
            v-if="canToggle"
            class="collapse-button"
            @click="toggleCollapse"
            :aria-expanded="!isCollapsed"
            :aria-label="isCollapsed ? t('menu.expand') : t('menu.collapse')"
            :disabled="isSearchActive"
          >
            <svg
              class="collapse-icon"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              :class="{ 'rotated': !isCollapsed }"
            >
              <path
                d="m12.14 8.753-5.482 4.796c-.646.566-1.658.106-1.658-.753V3.204a1 1 0 0 1 1.659-.753l5.48 4.796a1 1 0 0 1 0 1.506z"
                fill="currentColor"
              />
            </svg>
          </button>
        </div>
        <h4 class="menu-title" v-text="props.config.title" />
        <Checkbox
          class="menuconfig"
          v-if="props.config.isMenuconfig && props.config.isVisible"
          :config="props.config"
          @change="onChange"
        />
      </div>
    </div>
    <div
      v-if="props.config.type !== 'menu' && props.config.isVisible === false && props.config.isContainerVisible"
      class="readonly-container-row"
    >
      <span class="readonly-container-title">{{ props.config.title || props.config.prompt || props.config.name }}</span>
    </div>
  </div>
</template>

<style scoped>
.form-group {
  padding-left: 30px;
  overflow: hidden;
  margin-top: 9px;
  margin-bottom: 9px;
}
.config-el {

  border-radius: 3px;
  transition: background-color 0.1s ease;
  position: relative;
}
.config-el:hover {
  background-color: var(--vscode-notifications-background);
}
.submenu {

  overflow: hidden;
  padding: 0;
  margin: 9px 0;
  border-radius: 6px;
}

.comment-row {
  margin: 8px 0 10px 28px;
  padding: 10px 14px;
  border-left: 2px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.3));
  border-radius: 6px;
  background-color: var(--vscode-editorWidget-background, rgba(37, 37, 38, 0.4));
}

.comment-content {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.comment-stars {
  color: var(--vscode-descriptionForeground);
  font-family: var(--vscode-editor-font-family, monospace);
}

.comment-text {
  display: inline;
  margin: 0;
  color: var(--vscode-descriptionForeground);
  font-style: normal;
  line-height: 1.6;
  white-space: pre-wrap;
  font-family: var(--vscode-editor-font-family, monospace);
}

.menu-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.collapse-slot {
  width: 27px;
  height: 20px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.collapse-button {
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;
  color: var(--vscode-foreground);
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  border-radius: 3px;
  transition: background-color 0.2s;
  box-sizing: border-box;
}

.collapse-button:hover {
  background-color: var(--vscode-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
}

.collapse-button:active {
  background-color: var(--vscode-toolbar-activeBackground);
}

.collapse-button:disabled {
  cursor: default;
  opacity: 0.5;
}

.collapse-button:disabled:hover {
  background-color: transparent;
}

.collapse-button:disabled .collapse-icon:hover {
  opacity: 0.8;
}

.collapse-icon {
  transition: transform 0.2s ease;
  color: var(--vscode-icon-foreground);
  opacity: 0.8;
  display: inline-block;
}

.collapse-icon:hover {
  opacity: 1;
}

.collapse-icon.rotated {
  transform: rotate(90deg);
}

.menuconfig {
  padding-left: 0px;
  display: inline-block;
  margin-left: 15px;
  vertical-align: middle;
}
.menu-title {
  font-family: var(--vscode-font-family, "Segoe WPC", "Segoe UI", Tahoma, Geneva, Verdana, sans-serif);
  font-weight: 600;
  font-size: 14px;
  color: var(--vscode-settings-headerForeground, #888888);
  margin: 0;
  display: inline-block;
}

.readonly-container-row {
  padding: 6px 0 6px 28px;
  opacity: 0.75;
}

.readonly-container-title {
  font-weight: 600;
  color: var(--vscode-descriptionForeground, #888888);
}

.comment-help-icon {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
}

</style>
