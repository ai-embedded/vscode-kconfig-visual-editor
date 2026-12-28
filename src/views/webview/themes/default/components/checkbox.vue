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
import { ref, watch, computed, nextTick } from 'vue';
import { Menu } from "../../../../../menuconfig/Menu";
import { IconCheck, IconQuestion } from "@iconify-prerendered/vue-codicon";
import ConfigHelpSection from "./ConfigHelpSection.vue";
import { useMenuconfigStore } from "../../../store";
import { storeToRefs } from "pinia";
import { t } from "../../../i18n";

interface Props {
  config: Menu;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  change: [value: boolean];
}>();

const store = useMenuconfigStore();
const { closeAllHelpTimestamp } = storeToRefs(store);

const localValue = ref(props.config.value);
const isHelpVisible = ref(false);

const isReadonly = computed(() => {
  return props.config.isReadonly === true;
});

const valueSymbol = computed(() => {
  return localValue.value ? '*' : ' ';
});

function handleChange() {
  if (isReadonly.value) {

    localValue.value = props.config.value;
    return;
  }

  emit('change', localValue.value);
}

function toggleHelp() {
  isHelpVisible.value = !isHelpVisible.value;
  if (isHelpVisible.value) {
    store.requestMenuDetail(props.config.id);
  }
}

watch(() => props.config.value, (newValue) => {
  localValue.value = newValue;
});

watch(isReadonly, (newReadonly) => {
  if (newReadonly) {

    localValue.value = props.config.value;
  }
});

watch(localValue, (newValue, oldValue) => {
  if (isReadonly.value && newValue !== oldValue && newValue !== props.config.value) {

    void nextTick(() => {
      localValue.value = props.config.value;
    });
  }
});

watch(closeAllHelpTimestamp, () => {
  if (isHelpVisible.value) {
    isHelpVisible.value = false;
  }
});

</script>

<template>
  <div class="checkbox-container">
    <div class="field">
      <div style="display: flex; align-items: center;">
        <div class="checkbox-wrapper">

          <template v-if="isReadonly">
            <span
              :class="[
                'kconfig-value-fixed',
                { active: valueSymbol === '*' }
              ]"
            >
              {{ valueSymbol }}
            </span>
          </template>
          <template v-else>
            <label
              :class="[
                'vscode-checkbox',
                {
                  checked: localValue
                }
              ]"
              role="checkbox"
              :aria-checked="localValue?.toString() || 'false'"
            >
            <input
              type="checkbox"
              :id="props.config.id"
              v-model="localValue"
              @change="handleChange"
              style="display: none;"
              :data-config-id="props.config.id"
              class="checkbox-input"
            />
              <span class="icon">
                <IconCheck v-if="localValue" class="icon-checked" />
              </span>
            </label>
          </template>
          <label
            :for="props.config.id"
            :class="['checkbox-label', { readonly: isReadonly }]"
            :title="isReadonly ? (props.config.readonlyReason || t('config.readonlyDefault')) : ''"
          >
            {{ props.config.title }}
          </label>
          <div class="info-icon" @click="toggleHelp">
            <IconQuestion />
          </div>
        </div>
      </div>
    </div>

    <ConfigHelpSection v-show="isHelpVisible" :config="props.config" />
  </div>
</template>

<style scoped>
.checkbox-container {

  padding-left: 0px;
  margin-top: 9px;
  margin-bottom: 9px;
  overflow: hidden;
}

.field {
  margin-bottom: 0;
}

.checkbox-wrapper {
  display: flex;
  align-items: center;
  gap: 12px;
  position: relative;
}

.vscode-checkbox {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  user-select: none;
  font-family: var(
    --vscode-font-family,
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    Helvetica,
    Arial,
    sans-serif
  );
  font-size: 13px;
  color: var(--vscode-settings-checkboxForeground, #cccccc);
  outline: none;
  --check-border-color: var(--vscode-settings-checkboxBorder, #3c3c3c);
  --check-bg-color: var(--vscode-settings-checkboxBackground, #1e1e1e);
  --check-checked-bg: var(--vscode-settings-checkboxBackground, #0e639c);
}

.vscode-checkbox input[type="checkbox"] {
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  height: 1px;
  overflow: hidden;
  position: absolute;
  white-space: nowrap;
  width: 1px;
}

.vscode-checkbox .icon {
  align-items: center;
  background-color: var(--vscode-settings-checkboxBackground);
  background-size: 16px;
  border: 1px solid var(--vscode-settings-checkboxBorder);
  border-radius: 3px;
  box-sizing: border-box;
  color: var(--vscode-settings-checkboxForeground);
  display: flex;
  height: 18px;
  justify-content: center;
  margin-left: 0;
  margin-right: 9px;
  padding: 0;
  pointer-events: none;
  position: relative;
  width: 18px;
}

.vscode-checkbox.checked .icon {
  background-color: var(--vscode-button-background);
  border-color: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}

.vscode-checkbox.checked:hover .icon {
  background-color: var(--vscode-button-hoverBackground);
  border-color: var(--vscode-button-hoverBackground);
}

.vscode-checkbox.checked:active .icon {
  background-color: var(--vscode-button-activeBackground);
  border-color: var(--vscode-button-activeBackground);
}

.vscode-checkbox input[type="checkbox"]:hover + .icon {
  border-color: var(--vscode-focusBorder, #007acc);
}

.vscode-checkbox:focus-within .icon {
  border-color: var(--vscode-focusBorder);
}

.checkbox-label {
  font-size: 14px;
  color: var(--vscode-foreground);
  cursor: pointer;
  user-select: none;
}

.info-icon {
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
}

.info-icon:hover {
  color: var(--vscode-textLink-activeForeground);
}

.content {
  padding: 0 18px;
  overflow: hidden;
  transition: max-height 0.2s ease-out;
  margin: 10px;
}

.help-kconfig-title {
  padding: 0 18px;
  margin-left: 10px;
  margin-bottom: 6px;
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
  line-height: 1.5;
}

.help-section {
  margin-top: 8px;
  margin-left: 30px;
  padding: 12px 16px;
  background-color: var(--vscode-editorWidget-background, rgba(37, 37, 38, 0.6));
  border-left: 4px solid var(--vscode-textLink-foreground, #4db6ac);
  border-radius: 4px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
}

:global(.vscode-light) .help-section {
  background-color: rgba(245, 245, 245, 0.8);
  border-left-color: var(--vscode-textLink-foreground, #0066b8);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

:global(.vscode-dark) .help-section {
  background-color: rgba(45, 45, 48, 0.6);
  border-left-color: var(--vscode-textLink-foreground, #4db6ac);
}

.help-content {
  margin-left: 0;
  padding-left: 16px;
  margin-top: 4px;
}

.vscode-checkbox.readonly {
  opacity: 0.6;
  cursor: not-allowed;
  pointer-events: none;
}

.vscode-checkbox.readonly .icon {
  background-color: var(--vscode-input-background);
  border-color: var(--vscode-disabledForeground);
}

.checkbox-label.readonly {
  color: var(--vscode-disabledForeground);
  cursor: not-allowed;
}

.kconfig-value-fixed {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  box-sizing: border-box;
  margin-right: 9px;
  font-family: monospace;
  font-size: 14px;
  font-weight: bold;
  color: var(--vscode-settings-checkboxForeground, #cccccc);
  background-color: var(--vscode-input-background);
  border: 1px solid var(--vscode-contrastBorder, rgba(255, 255, 255, 0.1));
  border-radius: 3px;
  user-select: none;
  cursor: not-allowed;

  line-height: 1;
  text-align: center;
}

.kconfig-value-fixed.active {
  background-color: var(--vscode-button-background);
  border-color: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  box-sizing: border-box;
  cursor: default;
  opacity: 1;
  filter: none;
}
</style>
