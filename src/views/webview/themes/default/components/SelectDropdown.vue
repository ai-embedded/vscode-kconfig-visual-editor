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
import { ref, watch, computed, onMounted, nextTick } from 'vue';
import { Menu } from "../../../../../menuconfig/Menu";
import { IconQuestion, IconLock } from "@iconify-prerendered/vue-codicon";
import ConfigHelpSection from "./ConfigHelpSection.vue";
import { useMenuconfigStore } from "../../../store";
import { storeToRefs } from "pinia";
import { computeSelectWidth } from "../../shared/textWidth";

interface Props {
  config: Menu;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  change: [value: string | null];
}>();

const store = useMenuconfigStore();
const { closeAllHelpTimestamp } = storeToRefs(store);

const isOptional = computed(() => props.config.isOptional === true);
const isTristateChoice = computed(() => props.config.choiceType === 'tristate');
const options = computed(() => {
  return props.config.children || [];
});
const hasModules = computed(() =>
  options.value.some((c: Menu) => c.type === 'tristate' && c.allowedTristateValues?.includes('m'))
);
const canBeMMode = computed(() => isTristateChoice.value && hasModules.value);
const selectedYChild = computed(() =>
  options.value.find((c: Menu) => c.value === true || c.value === 'y')
);
const isMMode = computed(() => {
  if (!canBeMMode.value) {
    return false;
  }
  if (props.config.value === '__MODE_M__') {
    return true;
  }
  if (selectedYChild.value) {
    return false;
  }
  if (options.value.some((c: Menu) => c.value === 'm')) {
    return true;
  }
  return !isOptional.value && (props.config.value === null || props.config.value === undefined || props.config.value === '');
});

const resolveLocalValue = () => {
  if (isMMode.value) {
    return '__MODE_M__';
  }
  return props.config.value || '';
};

const localValue = ref(resolveLocalValue());
const isHelpVisible = ref(false);

const isReadonly = computed(() => {
  return props.config.isReadonly || false;
});

const readonlyReason = computed(() => {
  return props.config.readonlyReason;
});

const tristateMembers = computed(() =>
  options.value.filter((c: Menu) => c.isVisible !== false && c.type === 'tristate')
);

function toggleTristateMemberM(child: Menu, event: Event) {
  if (isReadonly.value || child.isReadonly) {
    return;
  }
  const checked = (event.target as HTMLInputElement).checked;
  const nextVal = checked ? 'm' : 'n';
  store.setMenuValueById(child.id, nextVal);
  store.sendNewValue({
    ...child,
    value: nextVal,
    lastModified: Date.now(),
  });
}

const selectRef = ref<HTMLSelectElement | null>(null);
const selectWidth = ref('140px');
let textMeasureCanvas: HTMLCanvasElement | null = null;

const optionLabels = computed(() =>
  options.value.map((opt: Menu) => opt.title || opt.name || opt.id || '').filter(Boolean)
);

const measureTextWidth = (text: string, font: string): number => {
  if (!textMeasureCanvas) {
    textMeasureCanvas = document.createElement('canvas');
  }
  const ctx = textMeasureCanvas.getContext('2d');
  if (!ctx) {
    return text.length * 8;
  }
  ctx.font = font;
  return ctx.measureText(text).width;
};

const updateSelectWidth = () => {
  const labels = optionLabels.value;
  const minWidth = 140;
  if (labels.length === 0) {
    selectWidth.value = `${minWidth}px`;
    return;
  }

  const target = selectRef.value;
  let font = '13px sans-serif';
  let paddingLeft = 8;
  let paddingRight = 32;
  let borderLeft = 1;
  let borderRight = 1;

  if (target && typeof window !== 'undefined') {
    const style = window.getComputedStyle(target);
    font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    paddingLeft = parseFloat(style.paddingLeft) || paddingLeft;
    paddingRight = parseFloat(style.paddingRight) || paddingRight;
    borderLeft = parseFloat(style.borderLeftWidth) || borderLeft;
    borderRight = parseFloat(style.borderRightWidth) || borderRight;
  }

  const arrowSize = 16;
  const arrowGap = 8;
  const arrowExtra = Math.max(0, arrowSize + arrowGap - paddingRight);
  const width = computeSelectWidth(
    labels,
    { paddingLeft, paddingRight, borderLeft, borderRight, arrowExtra },
    (text: string) => measureTextWidth(text, font),
    minWidth
  );
  selectWidth.value = `${width}px`;
};

function handleChange() {

  if (isReadonly.value) {
    return;
  }
  emit('change', localValue.value === '' ? null : localValue.value);
}

function toggleHelp() {
  isHelpVisible.value = !isHelpVisible.value;
  if (isHelpVisible.value) {
    store.requestMenuDetail(props.config.id);
  }
}

watch(() => [props.config.value, isMMode.value], () => {
  localValue.value = resolveLocalValue();
});

watch(optionLabels, () => {
  void nextTick(updateSelectWidth);
}, { immediate: true });

onMounted(() => {
  void nextTick(updateSelectWidth);
});

watch(closeAllHelpTimestamp, () => {
  if (isHelpVisible.value) {
    isHelpVisible.value = false;
  }
});
</script>

<template>
  <div class="select-dropdown-container" :class="{ readonly: isReadonly }">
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
        <select
          :id="props.config.id"
          ref="selectRef"
          v-model="localValue"
          @change="handleChange"
          class="select-dropdown"
          :class="{ readonly: isReadonly }"
          :disabled="isReadonly"
          :title="isReadonly ? readonlyReason : undefined"
          :style="{ width: selectWidth, maxWidth: '100%' }"
        >
          <option v-if="isOptional" value="">(None / n)</option>
          <option v-if="canBeMMode" value="__MODE_M__">Module (m)</option>
          <option v-for="option in options" :key="option.id" :value="option.name">
            {{ option.title }}
          </option>
        </select>
      </div>
      <div v-if="isMMode && tristateMembers.length > 0" class="tristate-choice-members">
        <label
          v-for="member in tristateMembers"
          :key="member.id"
          class="tristate-member-item"
        >
          <input
            type="checkbox"
            :checked="member.value === 'm'"
            :disabled="isReadonly || member.isReadonly"
            @change="toggleTristateMemberM(member, $event)"
          />
          <span>&lt;M&gt; {{ member.title || member.name }}</span>
        </label>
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
.select-dropdown-container {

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

.select-dropdown {
  --kconfig-select-arrow: url("data:image/svg+xml;charset=utf-8,%3Csvg width='16' height='16' viewBox='0 0 16 16' fill='none' xmlns='http://www.w3.org/2000/svg'%3E%3Cpath d='M4 6l4 4 4-4' stroke='%23C8C8C8' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --kconfig-select-bg: var(--vscode-dropdown-background, var(--vscode-input-background));
  --kconfig-select-border: var(--vscode-dropdown-border, var(--vscode-input-border));
  --kconfig-select-foreground: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
  --kconfig-select-shadow: none;

  width: auto;
  max-width: 100%;
  display: inline-block;
  align-self: flex-start;
  height: 26px;
  padding: 2px 32px 2px 8px;
  font-size: 13px;
  color: var(--kconfig-select-foreground);
  background-color: var(--kconfig-select-bg);
  border: 1px solid var(--kconfig-select-border);
  border-radius: 3px;
  outline: none;
  cursor: pointer;
  transition: border-color 0.12s ease-in-out, box-shadow 0.12s ease-in-out;
  appearance: none;
  -webkit-appearance: none;
  -moz-appearance: none;
  background-image: var(--kconfig-select-arrow);
  background-repeat: no-repeat;
  background-position: right 8px center;
  background-size: 16px;
  box-shadow: var(--kconfig-select-shadow);
}

.select-dropdown:hover {
  border-color: var(--kconfig-select-border);
}

.select-dropdown:focus {
  border-color: var(--vscode-focusBorder, var(--kconfig-select-border));
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, var(--kconfig-select-border));
}

:global(.vscode-light) .select-dropdown {
  border-color: rgba(0, 0, 0, 0.25);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}

:global(.vscode-light) .select-dropdown:hover:not(:disabled):not(:focus) {
  border-color: rgba(0, 0, 0, 0.35);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

:global(.vscode-light) .select-dropdown:focus {
  border-color: var(--vscode-focusBorder, #007acc);
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc), 0 1px 3px rgba(0, 0, 0, 0.1);
}

:global(.vscode-dark) .select-dropdown {
  border-color: rgba(255, 255, 255, 0.18);
}

:global(.vscode-dark) .select-dropdown:hover:not(:disabled):not(:focus) {
  border-color: rgba(255, 255, 255, 0.28);
}

:global(.vscode-dark) .select-dropdown:focus {
  border-color: var(--vscode-focusBorder, #007acc);
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc);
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

.select-dropdown-container.readonly {
  opacity: 0.7;
}

.readonly-icon {
  color: var(--vscode-descriptionForeground);
  font-size: 12px;
  margin-left: 4px;
}

.select-dropdown.readonly {
  background-color: var(--kconfig-select-bg);
  border-color: var(--kconfig-select-border);
  color: var(--vscode-descriptionForeground);
  cursor: not-allowed;
}

.select-dropdown:disabled {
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

:global(.vscode-light) .select-dropdown {
  --kconfig-select-arrow: url("data:image/svg+xml;charset=utf-8,%3Csvg width='16' height='16' viewBox='0 0 16 16' fill='none' xmlns='http://www.w3.org/2000/svg'%3E%3Cpath d='M4 6l4 4 4-4' stroke='%234B4B4B' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --kconfig-select-bg: var(--vscode-dropdown-background, #ffffff);
  --kconfig-select-border: rgba(50, 50, 50, 0.28);
  --kconfig-select-foreground: var(--vscode-dropdown-foreground, #202020);
  --kconfig-select-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

:global(.vscode-light) .select-dropdown:hover {
  --kconfig-select-border: rgba(50, 50, 50, 0.45);
  --kconfig-select-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
}

:global(.vscode-light) .select-dropdown:focus {
  --kconfig-select-border: var(--vscode-focusBorder, #007acc);
  --kconfig-select-shadow: 0 0 0 1px var(--vscode-focusBorder, #007acc);
  background-color: var(--kconfig-select-bg);
}

:global(.vscode-dark) .select-dropdown {
  --kconfig-select-border: var(--vscode-dropdown-border, rgba(255, 255, 255, 0.18));
  --kconfig-select-shadow: none;
}

.tristate-choice-members {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
  padding-left: 4px;
}

.tristate-member-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
}
</style>
