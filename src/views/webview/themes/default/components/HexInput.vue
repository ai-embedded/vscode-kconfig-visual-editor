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
import { ref, watch, computed } from 'vue';
import { Menu } from "../../../../../menuconfig/Menu";
import { IconQuestion, IconLock } from "@iconify-prerendered/vue-codicon";
import ConfigHelpSection from "./ConfigHelpSection.vue";
import { useMenuconfigStore } from "../../../store";
import { storeToRefs } from "pinia";
import {
  normalizeHexInput,
  clampHexValue,
  isSameHexValue,
  HEX_INPUT_PATTERN,
} from "../../shared/hexFormat";

interface Props {
  config: Menu;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  change: [value: string];
}>();

const store = useMenuconfigStore();
const { closeAllHelpTimestamp } = storeToRefs(store);

const localValue = ref(props.config.value ?? '0x0');
const isHelpVisible = ref(false);

const inputRef = ref<HTMLInputElement | null>(null);
const isComposing = ref(false);

function shouldSkipExternalValueSync(): boolean {
  if (isComposing.value) {
    return true;
  }
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return !!active && active === inputRef.value;
}

function onCompositionEnd() {
  isComposing.value = false;
  handleChange();
}

const isReadonly = computed(() => {
  return props.config.isReadonly || false;
});

const readonlyReason = computed(() => {
  return props.config.readonlyReason;
});

let lastCommittedValue: string = props.config.value ?? '0x0';

let pendingExternalSync = false;

function syncFromProps() {
  localValue.value = props.config.value ?? '0x0';
  lastCommittedValue = props.config.value ?? '0x0';
  pendingExternalSync = false;
}

function handleChange() {
  if (isReadonly.value) {
    return;
  }

  const result = normalizeHexInput(localValue.value, props.config.value);
  localValue.value = result.value;
  if (!result.valid) {

    syncFromProps();
    return;
  }

  const clamped = clampHexValue(result.value, props.config.range);
  if (clamped.clamped) {
    localValue.value = clamped.value;

    if (isSameHexValue(lastCommittedValue, clamped.value)) {
      if (pendingExternalSync) {
        syncFromProps();
      }
      return;
    }
    pendingExternalSync = false;
    lastCommittedValue = clamped.value;
    emit('change', clamped.value);
    return;
  }

  if (isSameHexValue(lastCommittedValue, result.value)) {
    if (pendingExternalSync) {
      syncFromProps();
    }
    return;
  }

  pendingExternalSync = false;
  lastCommittedValue = result.value;
  emit('change', result.value);
}

function toggleHelp() {
  isHelpVisible.value = !isHelpVisible.value;
  if (isHelpVisible.value) {
    store.requestMenuDetail(props.config.id);
  }
}

watch(() => props.config.value, (newValue) => {

  if (shouldSkipExternalValueSync()) {

    pendingExternalSync = true;
    return;
  }
  localValue.value = newValue ?? '0x0';

  lastCommittedValue = newValue ?? '0x0';
  pendingExternalSync = false;
});

watch(closeAllHelpTimestamp, () => {
  if (isHelpVisible.value) {
    isHelpVisible.value = false;
  }
});
</script>

<template>
  <div class="hex-input-container" :class="{ readonly: isReadonly }">
    <div class="input-group">
      <div class="label-row">

        <div class="icon-placeholder"></div>
        <label :for="props.config.id" class="input-label">
          {{ props.config.title }}
          <div v-if="isReadonly" class="readonly-icon" :title="readonlyReason">
            <IconLock />
          </div>
          <div class="info-icon" @click="toggleHelp">
            <IconQuestion />
          </div>
        </label>
      </div>
      <div class="field-row">
        <input
          type="text"
          :id="props.config.id"
          ref="inputRef"
          v-model="localValue"
          @change="handleChange"
          @blur="handleChange"
          @compositionstart="isComposing = true"
          @compositionend="onCompositionEnd"
          class="hex-input"
          :class="{ readonly: isReadonly }"
          :disabled="isReadonly"
          :placeholder="props.config.name"
          :pattern="HEX_INPUT_PATTERN.source"
          :title="isReadonly ? readonlyReason : undefined"
        />
      </div>
    </div>

    <div v-if="isReadonly && readonlyReason" class="readonly-notice">
      <IconLock class="readonly-notice-icon" />
      <span>{{ readonlyReason }}</span>
    </div>

    <ConfigHelpSection v-show="isHelpVisible" :config="props.config" />
  </div>
</template>

<style scoped>
.hex-input-container {

  padding-left: 0px;
  margin-top: 9px;
  margin-bottom: 9px;
  overflow: hidden;
}

.input-group {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}

.label-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
}

.icon-placeholder {
  width: 27px;
  flex-shrink: 0;
}

.input-label {
  font-size: 14px;
  color: var(--vscode-foreground);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.field-row {
  width: 100%;
  padding-left: 80px;
}

.hex-input {
  width: 80px;
  max-width: 100%;
  height: 24px;
  padding: 0 8px;
  font-size: 13px;
  line-height: 22px;
  font-family: monospace;
  color: var(--vscode-input-foreground);
  background-color: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, rgba(128, 128, 128, 0.35));
  border-radius: 2px;
  outline: none;
  box-sizing: border-box;
  transition: border-color 0.15s ease-in-out, box-shadow 0.15s ease-in-out;
  box-shadow: none;
}

.hex-input:hover:not(:disabled):not(:focus) {
  border-color: var(--vscode-input-border, rgba(128, 128, 128, 0.5));
}

.hex-input:focus {
  border-color: var(--vscode-focusBorder, #007acc);
  outline: none;
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc);
}

.hex-input::placeholder {
  color: var(--vscode-input-placeholderForeground);
}

.hex-input:invalid {
  border-color: var(--vscode-inputValidation-errorBorder);
}

:global(.vscode-light) .hex-input {
  border-color: rgba(0, 0, 0, 0.25);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}

:global(.vscode-light) .hex-input:hover:not(:disabled):not(:focus) {
  border-color: rgba(0, 0, 0, 0.35);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

:global(.vscode-light) .hex-input:focus {
  border-color: var(--vscode-focusBorder, #007acc);
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc), 0 1px 3px rgba(0, 0, 0, 0.1);
}

:global(.vscode-dark) .hex-input {
  border-color: rgba(255, 255, 255, 0.18);
}

:global(.vscode-dark) .hex-input:hover:not(:disabled):not(:focus) {
  border-color: rgba(255, 255, 255, 0.28);
}

:global(.vscode-dark) .hex-input:focus {
  border-color: var(--vscode-focusBorder, #007acc);
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc);
}

.help-text {
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  margin-top: 4px;
  margin-left: 212px;
  line-height: 1.4;
}

.info-icon {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: 4px;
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
  margin-left: 39px;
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

.hex-input-container.readonly {
  opacity: 0.7;
}

.readonly-icon {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
  margin-left: 4px;
}

.hex-input.readonly {
  background-color: var(--vscode-input-background);
  color: var(--vscode-descriptionForeground);
  cursor: not-allowed;
}

.hex-input:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.readonly-notice {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  padding: 4px 8px;
  background-color: var(--vscode-inputValidation-infoBackground);
  border: 1px solid var(--vscode-inputValidation-infoBorder);
  border-radius: 3px;
  font-size: 12px;
  color: var(--vscode-inputValidation-infoForeground);
}

.readonly-notice-icon {
  font-size: 12px;
  flex-shrink: 0;
}
</style>
