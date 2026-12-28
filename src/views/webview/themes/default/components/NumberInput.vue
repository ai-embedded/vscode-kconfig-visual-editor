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
  clampNumber,
  stepValue,
  toCommittedInt,
  isSameCommittedInt,
  type CommittedInt,
} from "./numberInputLogic";
import { rangeBoundToNumber } from "../../../../../menuconfig/rangeBounds";

interface Props {
  config: Menu;
}

const props = defineProps<Props>();
const emit = defineEmits<{

  change: [value: number | string];
}>();

const store = useMenuconfigStore();
const { closeAllHelpTimestamp } = storeToRefs(store);

const localValue = ref<CommittedInt>(toCommittedInt(props.config.value));
const isHelpVisible = ref(false);

const inputRef = ref<HTMLInputElement | null>(null);

const isFocused = ref(false);
const isComposing = ref(false);

function shouldSkipExternalValueSync(): boolean {
  if (isComposing.value) {
    return true;
  }
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return !!active && active === inputRef.value;
}

function onCompositionEnd(event?: Event) {
  isComposing.value = false;
  handleChange(event);
}

const isReadonly = computed(() => {
  return props.config.isReadonly || false;
});

const readonlyReason = computed(() => {
  return props.config.readonlyReason;
});

let lastCommittedValue: CommittedInt = toCommittedInt(props.config.value);

let pendingExternalSync = false;

function syncFromProps() {

  const committed = toCommittedInt(props.config.value);
  localValue.value = committed;
  lastCommittedValue = committed;
  pendingExternalSync = false;
}

function handleBlur(event?: Event) {
  isFocused.value = false;
  handleChange(event);
}

function handleChange(event?: Event) {
  if (isReadonly.value) {
    return;
  }

  const target = event?.target as HTMLInputElement | undefined;
  const rawInput = target ? target.value : localValue.value;
  const result = clampNumber(rawInput, props.config.range);
  if (result === null) {

    syncFromProps();
    return;
  }

  localValue.value = result.value;
  if (target && target.value !== String(result.value)) {
    target.value = String(result.value);
  }

  if (isSameCommittedInt(result.value, lastCommittedValue)) {
    if (pendingExternalSync) {
      syncFromProps();
    }
    return;
  }

  pendingExternalSync = false;
  lastCommittedValue = result.value;
  emit('change', result.value);
}

const rangeMinNumber = computed(() => rangeBoundToNumber(props.config.range?.[0]));
const rangeMaxNumber = computed(() => rangeBoundToNumber(props.config.range?.[1]));

const atRangeMin = computed(
  () => rangeMinNumber.value !== undefined && Number(localValue.value) <= rangeMinNumber.value
);
const atRangeMax = computed(
  () => rangeMaxNumber.value !== undefined && Number(localValue.value) >= rangeMaxNumber.value
);

function increment() {
  if (isReadonly.value) {
    return;
  }

  const result = stepValue(localValue.value, 1, props.config.range);
  if (result.changed) {
    localValue.value = result.value;
    handleChange();
  }
}

function decrement() {
  if (isReadonly.value) {
    return;
  }

  const result = stepValue(localValue.value, -1, props.config.range);
  if (result.changed) {
    localValue.value = result.value;
    handleChange();
  }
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

  const committed = toCommittedInt(newValue);
  localValue.value = committed;

  lastCommittedValue = committed;
  pendingExternalSync = false;
});

watch(closeAllHelpTimestamp, () => {
  if (isHelpVisible.value) {
    isHelpVisible.value = false;
  }
});
</script>

<template>
  <div class="number-input-container" :class="{ readonly: isReadonly }">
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
        <div class="number-input-wrapper" :class="{ focused: isFocused }">
          <button
            type="button"
            @click="decrement"
            class="number-button"
            :disabled="isReadonly || atRangeMin"
          >
            -
          </button>
          <input
            type="number"
            :id="props.config.id"
            ref="inputRef"
            v-model="localValue"
            @change="handleChange($event)"
            @blur="handleBlur($event)"
            @keydown.enter.prevent="handleChange($event)"
            @compositionstart="isComposing = true"
            @compositionend="onCompositionEnd"
            @focus="isFocused = true"
            class="number-input"
            :class="{ readonly: isReadonly }"
            :disabled="isReadonly"
            :min="rangeMinNumber"
            :max="rangeMaxNumber"
            :title="isReadonly ? readonlyReason : undefined"
          />
          <button
            type="button"
            @click="increment"
            class="number-button"
            :disabled="isReadonly || atRangeMax"
          >
            +
          </button>
        </div>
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
.number-input-container {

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

.number-input-wrapper {
  display: flex;
  align-items: center;
  gap: 0;
  flex: 0 0 auto;
  width: fit-content;
}

.number-button {
  width: 24px;
  height: 24px;
  padding: 0;
  font-size: 13px;
  color: var(--vscode-button-foreground);
  background-color: var(--vscode-button-background);
  border: 1px solid var(--vscode-button-border, var(--vscode-input-border, rgba(128, 128, 128, 0.35)));
  cursor: pointer;
  outline: none;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.15s ease-in-out, border-color 0.15s ease-in-out;
}

:global(.vscode-light) .number-button {
  border-color: rgba(0, 0, 0, 0.25);
}

:global(.vscode-dark) .number-button {
  border-color: rgba(255, 255, 255, 0.18);
}

.number-button:hover:not(:disabled) {
  background-color: var(--vscode-button-hoverBackground);
}

.number-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.number-button:first-child {
  border-radius: 2px 0 0 2px;
}

.number-button:last-child {
  border-radius: 0 2px 2px 0;
}

.number-input {
  width: 80px;
  height: 24px;
  padding: 0 8px;
  font-size: 13px;
  line-height: 22px;
  color: var(--vscode-input-foreground);
  background-color: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, rgba(128, 128, 128, 0.35));
  border-left: none;
  border-right: none;
  outline: none;
  text-align: center;
  box-sizing: border-box;
  transition: border-color 0.15s ease-in-out, box-shadow 0.15s ease-in-out;
}

.number-input::-webkit-outer-spin-button,
.number-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.number-input[type=number] {
  -moz-appearance: textfield;
}

:global(.vscode-light) .number-input {
  border-top-color: rgba(0, 0, 0, 0.25);
  border-bottom-color: rgba(0, 0, 0, 0.25);
}

:global(.vscode-dark) .number-input {
  border-top-color: rgba(255, 255, 255, 0.18);
  border-bottom-color: rgba(255, 255, 255, 0.18);
}

.number-input-container.readonly {
  opacity: 0.7;
}

.readonly-icon {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
  margin-left: 4px;
}

.number-input.readonly {
  background-color: var(--vscode-input-background);
  color: var(--vscode-descriptionForeground);
  cursor: not-allowed;
}

.number-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  background-color: var(--vscode-button-secondaryBackground);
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

.number-input:focus {
  border-top-color: var(--vscode-focusBorder, #007acc);
  border-bottom-color: var(--vscode-focusBorder, #007acc);
  outline: none;
  position: relative;
  z-index: 1;
}

.number-input:focus + .number-button {
  border-left-color: var(--vscode-focusBorder, #007acc);
}

.number-input-wrapper.focused .number-button:first-child {
  border-right-color: var(--vscode-focusBorder, #007acc);
}

.number-input-wrapper.focused .number-button {
  z-index: 0;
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
</style>
