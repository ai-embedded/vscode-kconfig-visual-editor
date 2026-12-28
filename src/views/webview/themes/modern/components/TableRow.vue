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

<script lang="ts">
interface CachedChoiceSelectStyle {
  font: string;
  paddingLeft: number;
  paddingRight: number;
  borderLeft: number;
  borderRight: number;
}

let sharedChoiceMeasureCanvas: HTMLCanvasElement | null = null;
let cachedChoiceSelectStyle: CachedChoiceSelectStyle | null = null;
let cachedChoiceStyleTheme: string | null = null;
</script>

<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted } from "vue";
import { useMenuconfigStore } from "../../../store";
import type { DisplayRow } from "../types";
import type { Menu } from "../../../../../menuconfig/Menu";
import { rangeBoundToNumber } from "../../../../../menuconfig/rangeBounds";

import {
  clampNumber,
  stepValue,
  toCommittedInt,
  isSameCommittedInt,
  type CommittedInt,
} from "../../default/components/numberInputLogic";
import {
  normalizeHexInput,
  clampHexValue,
  stepHexValue,
  DEFAULT_HEX_VALUE,
  HEX_VALUE_PATTERN,
  HEX_INPUT_PATTERN,
  isSameHexValue,
} from "../../shared/hexFormat";
import { normalizeTriValue, ensureAllowed, computeAllowedOptions } from "../../shared/tristate";
import type { TriValue } from "../../shared/tristate";
import { computeSelectWidth } from "../../shared/textWidth";
import { isSearchActive as isSearchKeywordActive } from "../../shared/searchKeyword";

const props = defineProps<{
  row: DisplayRow;
  collapsed: boolean;
  hidden: boolean;
  treeVersion?: number;
}>();

const emit = defineEmits<{
  (event: "updateCollapse", id: string, value: boolean): void;
}>();

const store = useMenuconfigStore();

const isMenuRow = computed(() => props.row.type === "menu");
const isChoiceRow = computed(() => props.row.type === "choice");
const isBoolRow = computed(() => props.row.type === "bool");
const isTristateRow = computed(() => props.row.type === "tristate");
const isStringRow = computed(() => props.row.type === "string");
const isIntRow = computed(() => props.row.type === "int");
const isHexRow = computed(() => props.row.type === "hex");
const isCommentRow = computed(() => props.row.type === "comment");
const isMenuConfig = computed(() => props.row.item.isMenuconfig === true);
const isTristateMenuConfig = computed(() => isMenuConfig.value && props.row.item.type === "tristate");

const canToggleMenu = computed(() => {
  if (!isMenuRow.value) {
    return false;
  }
  return props.row.hasChildren === true;
});

const isSearchActive = computed(() => isSearchKeywordActive(store.searchString));

const allowedTriOptions = computed<TriValue[]>(() => {
  void props.treeVersion;
  return computeAllowedOptions(props.row.item.allowedTristateValues);
});

const triSelectOptions = computed<Array<{ value: TriValue; disabled: boolean }>>(() =>
  (["n", "m", "y"] as TriValue[]).map((option) => ({
    value: option,
    disabled: !allowedTriOptions.value.includes(option),
  }))
);

const isTriSelectDisabled = computed(
  () => isReadonly.value || allowedTriOptions.value.length <= 1
);

const isContainerOnlyReadonly = computed(() => {
  void props.treeVersion;
  return props.row.item.isVisible === false && props.row.item.isContainerVisible === true;
});
const isReadonly = computed(() => {
  void props.treeVersion;
  return props.row.item.isReadonly === true || isContainerOnlyReadonly.value;
});
const readonlyReason = computed(() => {
  void props.treeVersion;
  return props.row.item.readonlyReason || "";
});

const propertyLabel = computed(() => props.row.item.title || props.row.item.name || props.row.id);

const indentStyle = computed(() => ({
  paddingLeft: `${props.row.level * 20 + (isMenuRow.value ? 4 : 28)}px`,
}));

const helpIndentStyle = computed(() => ({
  paddingLeft: `${props.row.level * 20 + 32}px`,
}));

const canShowHelp = computed(() => {
  if (isCommentRow.value) {
    return true;
  }

  if (isMenuRow.value && !isMenuConfig.value) {
    return false;
  }
  return true;
});

const helpVisible = computed(() => store.helpOpenById[props.row.item.id] === true);

const collapsed = ref(props.collapsed);
function updateCollapseState(
  value: boolean,
  options: { emit?: boolean } = {}
) {
  const { emit: shouldEmit = true } = options;
  collapsed.value = value;
  if (shouldEmit) {
    emit("updateCollapse", props.row.id, value);
  }
}

watch(
  () => props.collapsed,
  (value) => {
    updateCollapseState(value, { emit: false });
  }
);

const expandIcon = computed(() => {
  if (!canToggleMenu.value) {
    return "▶";
  }
  return collapsed.value ? "▶" : "▼";
});

const initialRowType = props.row.type;
const initialItemValue = props.row.item.value;
const initialIsMenuConfig = props.row.item.isMenuconfig === true;
const initialIsTristateMenuConfig = initialIsMenuConfig && props.row.item.type === "tristate";
const needsBoolMirror =
  initialRowType === "bool" || (initialRowType === "menu" && initialIsMenuConfig && !initialIsTristateMenuConfig);
const needsTristateMirror =
  initialRowType === "tristate" || (initialRowType === "menu" && initialIsTristateMenuConfig);
const needsStringMirror = initialRowType === "string";
const needsIntMirror = initialRowType === "int";
const needsHexMirror = initialRowType === "hex";
const needsChoiceMirror = initialRowType === "choice";

const boolValue = ref(needsBoolMirror ? toBoolean(initialItemValue) : false);
const triValue = ref<TriValue>(
  needsTristateMirror ? ensureTriValueAllowed(normalizeTriValue(initialItemValue)) : "n"
);
const stringValue = ref(needsStringMirror ? toStringValue(initialItemValue) : "");
const numberValue = ref<CommittedInt>(needsIntMirror ? toNumberValue(initialItemValue) : 0);
const hexValue = ref(needsHexMirror ? toHexValue(initialItemValue) : DEFAULT_HEX_VALUE);
const choiceValue = ref(needsChoiceMirror ? toChoiceValue(initialItemValue) : "");

const numberText = ref(needsIntMirror ? String(numberValue.value) : "0");
const hexText = ref(needsHexMirror ? hexValue.value : DEFAULT_HEX_VALUE);

function setNumberMirror(value: CommittedInt) {
  numberValue.value = value;
  numberText.value = String(value);
}

function setHexMirror(value: string) {
  hexValue.value = value;
  hexText.value = value;
}

let lastCommittedStringValue = needsStringMirror ? stringValue.value : "";

let lastCommittedNumberValue: CommittedInt = needsIntMirror ? numberValue.value : 0;
let lastCommittedHexValue = needsHexMirror ? hexValue.value : DEFAULT_HEX_VALUE;

let pendingExternalValue: { value: unknown } | null = null;

const stringInputRef = ref<HTMLInputElement | null>(null);
const numberInputRef = ref<HTMLInputElement | null>(null);
const hexInputRef = ref<HTMLInputElement | null>(null);
const isComposing = ref(false);

function isRowEditorActive(): boolean {
  if (isComposing.value) {
    return true;
  }
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (!active) {
    return false;
  }
  return (
    active === stringInputRef.value ||
    active === numberInputRef.value ||
    active === hexInputRef.value
  );
}

function applyExternalValue(value: unknown) {
  switch (props.row.type) {
    case "bool":
      boolValue.value = toBoolean(value);
      break;
    case "tristate":
      triValue.value = ensureTriValueAllowed(normalizeTriValue(value));
      break;
    case "menu":
      if (isMenuConfig.value) {
        if (isTristateMenuConfig.value) {
          triValue.value = ensureTriValueAllowed(normalizeTriValue(value));
          if (triValue.value !== "y" && triValue.value !== "m") {
            updateCollapseState(true);
          }
        } else {
          boolValue.value = toBoolean(value);
          if (!boolValue.value) {
            updateCollapseState(true);
          }
        }
      }
      break;
    case "string": {

      const nextString = toStringValue(value);
      stringValue.value = nextString;
      lastCommittedStringValue = nextString;
      break;
    }
    case "int": {

      const nextInt = toNumberValue(value);
      setNumberMirror(nextInt);
      lastCommittedNumberValue = nextInt;
      break;
    }
    case "hex": {
      const nextHex = toHexValue(value);
      setHexMirror(nextHex);
      lastCommittedHexValue = nextHex;
      break;
    }
    case "choice":
      choiceValue.value = toChoiceValue(value);
      break;
    default:
      break;
  }
  pendingExternalValue = null;
}

watch(
  () => {
    void props.treeVersion;
    return props.row.item.value;
  },
  (value) => {
    if (isRowEditorActive()) {

      pendingExternalValue = { value };
      return;
    }
    applyExternalValue(value);
  }
);

if (needsTristateMirror) {
  watch(allowedTriOptions, () => {
    triValue.value = ensureTriValueAllowed(triValue.value);
  });
}

const isChoiceOptional = computed(() => isChoiceRow.value && props.row.item.isOptional === true);
const isTristateChoice = computed(() => isChoiceRow.value && props.row.item.choiceType === "tristate");
const choiceHasModules = computed(() => {
  if (!isChoiceRow.value) {
    return false;
  }
  void props.treeVersion;
  return (props.row.item.children || []).some(
    (c: Menu) => c.type === "tristate" && c.allowedTristateValues?.includes("m")
  );
});
const choiceCanBeMMode = computed(() => isChoiceRow.value && isTristateChoice.value && choiceHasModules.value);
const choiceSelectedYChild = computed(() => {
  if (!isChoiceRow.value) {
    return undefined;
  }
  void props.treeVersion;
  return (props.row.item.children || []).find((c: Menu) => c.value === true || c.value === "y");
});
const isChoiceMMode = computed(() => {
  if (!isChoiceRow.value || !choiceCanBeMMode.value) {
    return false;
  }
  void props.treeVersion;
  if (props.row.item.value === "__MODE_M__") {
    return true;
  }
  if (choiceSelectedYChild.value) {
    return false;
  }
  if ((props.row.item.children || []).some((c: Menu) => c.value === "m")) {
    return true;
  }
  return !isChoiceOptional.value && (props.row.item.value === null || props.row.item.value === undefined || props.row.item.value === "");
});
const choiceTristateMembers = computed(() => {
  if (!isChoiceRow.value) {
    return [];
  }
  void props.treeVersion;
  return (props.row.item.children || []).filter((c: Menu) => c.isVisible !== false && c.type === "tristate");
});

const choiceOptions = computed<Array<{ id: string; name: string; title: string }>>(() => {
  if (!isChoiceRow.value) {
    return [];
  }
  void props.treeVersion;
  const opts: Array<{ id: string; name: string; title: string }> = [];
  if (isChoiceOptional.value) {
    opts.push({ id: "__none__", name: "", title: "(None / n)" });
  }
  if (choiceCanBeMMode.value) {
    opts.push({ id: "__mode_m__", name: "__MODE_M__", title: "Module (m)" });
  }
  for (const child of props.row.item.children || []) {
    opts.push({
      id: child.id,
      name: child.name,
      title: child.title || child.name,
    });
  }
  return opts;
});

const choiceSelectRef = ref<HTMLSelectElement | null>(null);
const choiceSelectWidth = ref("140px");

const choiceOptionLabels = computed(() => {
  if (!isChoiceRow.value) {
    return [];
  }
  return choiceOptions.value
    .map((option: { title?: string; name?: string }) => option.title || option.name || "")
    .filter(Boolean);
});

const measureChoiceTextWidth = (text: string, font: string): number => {
  if (!sharedChoiceMeasureCanvas) {
    sharedChoiceMeasureCanvas = document.createElement("canvas");
  }
  const ctx = sharedChoiceMeasureCanvas.getContext("2d");
  if (!ctx) {
    return text.length * 8;
  }
  ctx.font = font;
  return ctx.measureText(text).width;
};

const updateChoiceSelectWidth = () => {
  const labels = choiceOptionLabels.value;
  const minWidth = 140;
  if (!isChoiceRow.value || labels.length === 0) {
    choiceSelectWidth.value = `${minWidth}px`;
    return;
  }

  let font = "13px sans-serif";
  let paddingLeft = 10;
  let paddingRight = 28;
  let borderLeft = 1;
  let borderRight = 1;

  const currentTheme = store.colorThemeKind;
  if (cachedChoiceSelectStyle && cachedChoiceStyleTheme === currentTheme) {
    ({ font, paddingLeft, paddingRight, borderLeft, borderRight } = cachedChoiceSelectStyle);
  } else {
    const target = choiceSelectRef.value;
    if (target && typeof window !== "undefined") {
      const style = window.getComputedStyle(target);
      font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      paddingLeft = parseFloat(style.paddingLeft) || paddingLeft;
      paddingRight = parseFloat(style.paddingRight) || paddingRight;
      borderLeft = parseFloat(style.borderLeftWidth) || borderLeft;
      borderRight = parseFloat(style.borderRightWidth) || borderRight;
      cachedChoiceSelectStyle = {
        font,
        paddingLeft,
        paddingRight,
        borderLeft,
        borderRight,
      };
      cachedChoiceStyleTheme = currentTheme;
    }
  }

  const arrowSize = 14;
  const arrowGap = 10;
  const width = computeSelectWidth(
    labels,
    { paddingLeft, paddingRight, borderLeft, borderRight, arrowExtra: arrowSize + arrowGap },
    (text: string) => measureChoiceTextWidth(text, font),
    minWidth
  );
  choiceSelectWidth.value = `${width}px`;
};

const rangeMin = computed(() => {
  void props.treeVersion;
  return rangeBoundToNumber(props.row.item.range?.[0]);
});
const rangeMax = computed(() => {
  void props.treeVersion;
  return rangeBoundToNumber(props.row.item.range?.[1]);
});

let choiceWidthScheduled = false;
function scheduleChoiceSelectWidth() {
  if (!isChoiceRow.value || choiceWidthScheduled) {
    return;
  }
  choiceWidthScheduled = true;
  void nextTick(() => {
    choiceWidthScheduled = false;
    updateChoiceSelectWidth();
  });
}

if (needsChoiceMirror) {
  watch(choiceOptionLabels, () => {
    scheduleChoiceSelectWidth();
  }, { immediate: true });

  watch(() => props.row.id, () => {
    scheduleChoiceSelectWidth();
  });

  onMounted(() => {
    scheduleChoiceSelectWidth();
  });
}

function toggleHelp() {

  store.toggleMenuHelp(props.row.item.id);
}

function toggleMenu() {
  if (!canToggleMenu.value) {
    return;
  }

  if (isSearchActive.value) {
    return;
  }
  if (isMenuConfig.value && !boolValue.value) {
    return;
  }
  const next = !collapsed.value;
  updateCollapseState(next);
}

function onPropertyContentClick(event: MouseEvent) {
  if (!isMenuRow.value) {
    return;
  }

  if (!canToggleMenu.value) {
    return;
  }

  const target = event.target as HTMLElement | null;
  if (target?.closest(".expand-icon, .help-icon, .toggle-switch")) {
    return;
  }

  event.stopPropagation();
  toggleMenu();
}

function onMenuConfigToggle(event: Event) {
  if (isReadonly.value) {
    (event.target as HTMLInputElement).checked = boolValue.value;
    return;
  }

  const value = (event.target as HTMLInputElement).checked;
  boolValue.value = value;
  updateValue(value);

  if (value) {
    updateCollapseState(false);
  } else {
    updateCollapseState(true);
  }
}

function onBooleanToggle(event: Event) {
  if (isReadonly.value) {
    (event.target as HTMLInputElement).checked = boolValue.value;
    return;
  }
  const value = (event.target as HTMLInputElement).checked;
  boolValue.value = value;
  updateValue(value);
}

function onTriValueChange(event: Event) {
  if (isTriSelectDisabled.value) {
    event.preventDefault();
    triValue.value = ensureTriValueAllowed(normalizeTriValue(props.row.item.value));
    return;
  }
  const target = event.target as HTMLSelectElement;
  const next = ensureTriValueAllowed(normalizeTriValue(target.value));
  const current = ensureTriValueAllowed(normalizeTriValue(props.row.item.value));
  if (next !== triValue.value) {
    triValue.value = next;
  }
  if (next !== current) {
    updateValue(next);
  }
  if (isMenuConfig.value) {
    updateCollapseState(next === "n");
  }
}

function onStringInput(event: Event) {
  const target = event.target as HTMLInputElement | null;
  if (!target) {
    return;
  }
  stringValue.value = target.value;
}

function onStringCompositionEnd(event: Event) {
  isComposing.value = false;

  onStringCommit(event);
}

function onNumberCompositionEnd(event: Event) {
  isComposing.value = false;
  onNumberCommit(event);
}

function onHexCompositionEnd(event: Event) {
  isComposing.value = false;
  onHexCommit(event);
}

function onStringCommit(event?: Event) {
  if (isReadonly.value) {
    stringValue.value = toStringValue(props.row.item.value);
    return;
  }
  const inputValue = (() => {
    const target = event?.target as HTMLInputElement | null;
    return target ? target.value : stringValue.value;
  })();
  stringValue.value = inputValue;

  if (inputValue === lastCommittedStringValue) {

    const target = event?.target as HTMLInputElement | undefined;
    if (pendingExternalValue) {
      applyExternalValue(pendingExternalValue.value);
      if (target) {
        target.value = stringValue.value;
      }
    }
    return;
  }

  pendingExternalValue = null;
  lastCommittedStringValue = inputValue;
  updateValue(inputValue);
}

function onNumberInput(event: Event) {
  const target = event.target as HTMLInputElement | null;
  if (!target) {
    return;
  }
  numberText.value = target.value;
}

function onHexInput(event: Event) {
  const target = event.target as HTMLInputElement | null;
  if (!target) {
    return;
  }
  hexText.value = target.value;
}

function onNumberCommit(event?: Event) {
  if (isReadonly.value) {
    setNumberMirror(toNumberValue(props.row.item.value));
    return;
  }
  const target = event?.target as HTMLInputElement | undefined;
  const eventValue = target ? target.value : numberText.value;
  const result = clampNumber(eventValue, props.row.item.range);
  if (result === null) {

    const fallback = toNumberValue(props.row.item.value);
    setNumberMirror(fallback);
    if (target) {
      target.value = String(fallback);
    }
    return;
  }
  setNumberMirror(result.value);

  if (target) {
    target.value = String(result.value);
  }

  if (isSameCommittedInt(result.value, lastCommittedNumberValue)) {

    if (pendingExternalValue) {
      applyExternalValue(pendingExternalValue.value);
      if (target) {
        target.value = numberText.value;
      }
    }
    return;
  }
  pendingExternalValue = null;
  lastCommittedNumberValue = result.value;
  updateValue(result.value);
}

function onNumberStep(delta: number) {
  if (isReadonly.value) {
    return;
  }

  const stepped = stepValue(numberValue.value, delta, props.row.item.range);

  if (!stepped.changed) {
    return;
  }
  setNumberMirror(stepped.value);
  onNumberCommit();
}

function onHexCommit(event?: Event) {
  if (isReadonly.value) {
    setHexMirror(toHexValue(props.row.item.value));
    return;
  }
  const target = event?.target as HTMLInputElement | undefined;
  const eventValue = target ? target.value : hexText.value;
  const formatted0 = formatHexString(eventValue);

  const clamped = clampHexValue(formatted0, props.row.item.range);
  const formatted = clamped.clamped ? clamped.value : formatted0;
  setHexMirror(formatted);
  if (target && target.value !== formatted) {
    target.value = formatted;
  }

  if (isSameHexValue(lastCommittedHexValue, formatted)) {

    if (pendingExternalValue) {
      applyExternalValue(pendingExternalValue.value);
      if (target) {
        target.value = hexText.value;
      }
    }
    return;
  }
  pendingExternalValue = null;
  lastCommittedHexValue = formatted;
  updateValue(formatted);
}

function onHexStep(delta: number) {
  if (isReadonly.value) {
    return;
  }

  const stepped = stepHexValue(hexValue.value, delta, props.row.item.range);
  if (!stepped.changed) {
    return;
  }
  const formatted = stepped.value;
  setHexMirror(formatted);

  pendingExternalValue = null;
  lastCommittedHexValue = formatted;
  updateValue(formatted);
}

function onChoiceChange(event: Event) {
  if (isReadonly.value) {
    event.preventDefault();
    choiceValue.value = isChoiceMMode.value ? "__MODE_M__" : toChoiceValue(props.row.item.value);
    return;
  }
  const value = (event.target as HTMLSelectElement).value;
  choiceValue.value = value;
  updateValue(value === "" ? null : value);
}

function onChoiceTristateMemberToggle(child: Menu, event: Event) {
  if (isReadonly.value || child.isReadonly) {
    return;
  }
  const checked = (event.target as HTMLInputElement).checked;
  const nextVal = checked ? "m" : "n";
  store.setMenuValueById(child.id, nextVal);
  store.sendNewValue({
    ...child,
    value: nextVal,
    lastModified: Date.now(),
  });
}

function updateValue(value: any) {
  const updated = {
    ...props.row.item,
    value,
    lastModified: Date.now(),
  } as Menu;

  store.setMenuValueById(props.row.item.id, value);
  store.sendNewValue(updated);
}

function toBoolean(value: any): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "y" || value === "Y" || value === 1 || value === "1") {
    return true;
  }
  return false;
}

function ensureTriValueAllowed(value: TriValue): TriValue {
  return ensureAllowed(value, allowedTriOptions.value);
}

function toStringValue(value: any): string {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value);
}

function toNumberValue(value: any): CommittedInt {
  return toCommittedInt(value);
}

function toHexValue(value: any): string {

  if (value === "") {
    return "";
  }

  if (typeof value === "string" && HEX_VALUE_PATTERN.test(value)) {
    return value;
  }
  if (typeof value === "number") {
    return `0x${value.toString(16)}`;
  }
  const parsed = parseInt(String(value), 16);
  if (!Number.isNaN(parsed)) {
    return `0x${parsed.toString(16)}`;
  }
  return DEFAULT_HEX_VALUE;
}

function formatHexString(raw: string): string {
  const text = raw.trim();
  const fallback = toHexValue(props.row.item.value);
  if (!text) {
    return fallback;
  }

  return normalizeHexInput(text, fallback).value;
}

function toChoiceValue(value: any): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "object" && value !== null && "name" in value) {
    return String((value as { name: string }).name);
  }
  return String(value);
}

</script>

<template>
  <div
    class="table-row"
    data-testid="config-row"
    :data-symbol="props.row.item.name || undefined"
    :class="[
      { 'menu-row': isMenuRow, 'comment-row': isCommentRow, readonly: isReadonly },
      { collapsed }
    ]"
    v-if="!hidden"
  >
    <template v-if="isCommentRow">
      <div class="table-cell comment-full-col">
        <div class="comment-content" :style="indentStyle">
          <span class="comment-stars">***</span>
          <span class="comment-text">{{ props.row.item.title || props.row.item.prompt }}</span>
          <span class="comment-stars">***</span>
          <button v-if="canShowHelp" class="help-icon" type="button" @click.stop="toggleHelp">?</button>
        </div>
      </div>
    </template>
    <template v-else>
      <div class="table-cell property-col">
        <div
          class="property-content"
          :class="{ 'menu-clickable': isMenuRow && canToggleMenu }"
          :style="indentStyle"
          @click="onPropertyContentClick"
        >
          <button
            v-if="isMenuRow && canToggleMenu"
            class="expand-icon"
            type="button"
            :aria-expanded="!collapsed"
            :disabled="isSearchActive"
            @click.stop="toggleMenu"
          >
            {{ expandIcon }}
          </button>
          <span v-else-if="isMenuRow" class="expand-icon-placeholder" aria-hidden="true"></span>
          <span class="property-name">{{ propertyLabel }}</span>
          <span v-if="isReadonly" class="readonly-tag" :title="readonlyReason">LOCK</span>
          <button v-if="canShowHelp" class="help-icon" type="button" @click.stop="toggleHelp">?</button>
        </div>
      </div>
      <div class="table-cell value-col">
        <template v-if="isMenuRow">
          <template v-if="isMenuConfig">
            <select
              v-if="isTristateMenuConfig"
              class="select-input"
              :value="triValue"
              :disabled="isTriSelectDisabled"
              @change="onTriValueChange"
            >
              <option
                v-for="option in triSelectOptions"
                :key="option.value"
                :value="option.value"
                :disabled="option.disabled"
              >
                {{ option.value }}
              </option>
            </select>
            <label v-else class="toggle-switch">
              <input
                type="checkbox"
                :checked="boolValue"
                :disabled="isReadonly"
                @change="onMenuConfigToggle"
              />
              <span class="toggle-slider"></span>
            </label>
          </template>
        </template>
        <template v-else-if="isBoolRow">
          <label class="toggle-switch">
            <input
              type="checkbox"
              :checked="boolValue"
              :disabled="isReadonly"
              @change="onBooleanToggle"
            />
            <span class="toggle-slider"></span>
          </label>
        </template>
        <template v-else-if="isTristateRow">
          <select
            class="select-input"
            :value="triValue"
            :disabled="isTriSelectDisabled"
            @change="onTriValueChange"
          >
            <option
              v-for="option in triSelectOptions"
              :key="option.value"
              :value="option.value"
              :disabled="option.disabled"
            >
              {{ option.value }}
            </option>
          </select>
        </template>
        <template v-else-if="isIntRow">
          <div class="number-input-wrapper">
            <input
              class="text-input number-input"
              type="number"
              ref="numberInputRef"
              :min="rangeMin"
              :max="rangeMax"
              :value="numberText"
              :disabled="isReadonly"
              @input="onNumberInput"
              @change="onNumberCommit($event)"
              @blur="onNumberCommit($event)"
              @keydown.enter.prevent="onNumberCommit($event)"
              @compositionstart="isComposing = true"
              @compositionend="onNumberCompositionEnd($event)"
            />
            <div class="number-arrows">
              <button type="button" @click="onNumberStep(1)" :disabled="isReadonly">▲</button>
              <button type="button" @click="onNumberStep(-1)" :disabled="isReadonly">▼</button>
            </div>
          </div>
        </template>
        <template v-else-if="isHexRow">
          <div class="hex-input-wrapper">
            <input
              class="text-input hex-input"
              type="text"
              ref="hexInputRef"
              :value="hexText"
              :disabled="isReadonly"
              :pattern="HEX_INPUT_PATTERN.source"
              @input="onHexInput"
              @change="onHexCommit($event)"
              @blur="onHexCommit($event)"
              @keydown.enter.prevent="onHexCommit($event)"
              @compositionstart="isComposing = true"
              @compositionend="onHexCompositionEnd($event)"
            />
            <div class="number-arrows">
              <button type="button" @click="onHexStep(1)" :disabled="isReadonly">▲</button>
              <button type="button" @click="onHexStep(-1)" :disabled="isReadonly">▼</button>
            </div>
          </div>
        </template>
        <template v-else-if="isStringRow">
          <input
            class="text-input string-input"
            type="text"
            ref="stringInputRef"
            :value="stringValue"
            :disabled="isReadonly"
            @input="onStringInput"
            @change="onStringCommit"
            @blur="onStringCommit"
            @compositionstart="isComposing = true"
            @compositionend="onStringCompositionEnd"
          />
        </template>
        <template v-else-if="isChoiceRow">
          <div class="choice-control-group">
            <select
              class="select-input"
              ref="choiceSelectRef"
              :value="isChoiceMMode ? '__MODE_M__' : choiceValue"
              :disabled="isReadonly"
              @change="onChoiceChange"
              :style="{ width: choiceSelectWidth, maxWidth: '100%' }"
            >
              <option
                v-for="option in choiceOptions"
                :key="option.id || option.name"
                :value="option.name"
              >
                {{ option.title }}
              </option>
            </select>
            <div v-if="isChoiceMMode && choiceTristateMembers.length > 0" class="tristate-choice-members">
              <label
                v-for="member in choiceTristateMembers"
                :key="member.id"
                class="tristate-member-item"
              >
                <input
                  type="checkbox"
                  :checked="member.value === 'm'"
                  :disabled="isReadonly || member.isReadonly"
                  @change="onChoiceTristateMemberToggle(member, $event)"
                />
                <span>&lt;M&gt; {{ member.title || member.name }}</span>
              </label>
            </div>
          </div>
        </template>
        <template v-else>
          <span class="plain-value">{{ props.row.item.value }}</span>
        </template>
      </div>
    </template>
  </div>

  <div v-if="helpVisible && canShowHelp && !hidden" class="help-row" :style="helpIndentStyle">
    <p v-if="props.row.item.name"><strong>Name:</strong> {{ props.row.item.name }}</p>
    <p v-if="props.row.item.prompt"><strong>Prompt:</strong> {{ props.row.item.prompt }}</p>
    <p><strong>Type:</strong> {{ props.row.item.type }}</p>
    <p v-if="!isCommentRow"><strong>Value:</strong> {{ props.row.item.value ?? 'n' }}</p>
    <div v-if="props.row.item.defaults && props.row.item.defaults.length > 0">
      <strong>Defaults:</strong>
      <ul>
        <li v-for="(def, index) in props.row.item.defaults" :key="index">
          {{ def.value }}{{ def.condition ? ` if ${def.condition}` : '' }}
        </li>
      </ul>
    </div>
    <p v-if="props.row.item.selectInfo"><strong>Selects:</strong> {{ props.row.item.selectInfo }}</p>
    <p v-if="props.row.item.selectedByInfo"><strong>Selected by:</strong> {{ props.row.item.selectedByInfo }}</p>
    <p v-if="props.row.item.implyInfo"><strong>Implies:</strong> {{ props.row.item.implyInfo }}</p>
    <p v-if="props.row.item.directDepExpr">
      <strong>Depends on:</strong> {{ props.row.item.directDepExpr }}<span v-if="props.row.item.directDepValue"> ({{ props.row.item.directDepValue }})</span>
    </p>
    <p v-if="props.row.item.menuPath"><strong>Menu path:</strong> {{ props.row.item.menuPath }}</p>
    <p v-if="props.row.item.sourceFile && props.row.item.linenr">
      <strong>Location:</strong> {{ props.row.item.sourceFile }}:{{ props.row.item.linenr }}
    </p>
    <div v-if="props.row.item.help" class="help-content" v-html="props.row.item.help"></div>
    <div v-if="props.row.item.sourceFiles && props.row.item.sourceFiles.length">
      <strong>Includes:</strong>
      <ul>
        <li v-for="(file, index) in props.row.item.sourceFiles" :key="index">{{ file }}</li>
      </ul>
    </div>
  </div>
</template>

<style scoped lang="scss">
.table-row {
  display: flex;
  border-bottom: 1px solid var(--border-color);
  min-height: 36px;
  transition: background-color 0.2s ease;
}

.table-row.menu-row {
  background-color: var(--bg-secondary);
}

.table-row.comment-row {
  background-color: var(--bg-secondary);
}

.table-row.readonly .property-name {
  color: var(--text-secondary);
}

.table-row:hover {
  background-color: var(--bg-hover);
}

.table-cell {
  display: flex;
  align-items: center;
  padding: 8px 12px;
}

.table-cell.property-col {
  flex: 1;
  border-right: 1px solid var(--border-color);
}

.table-cell.value-col {
  flex: 2;
  min-width: 160px;
  padding-left: 20px;
  justify-content: flex-start;
}

.table-cell.comment-full-col {
  flex: 1 1 100%;
  border-right: none;
  padding: 8px 0;
}

.comment-content {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding-top: 1px;
  padding-bottom: 1px;
  padding-right: 16px;
}

.comment-stars {
  color: var(--text-secondary);
  font-family: var(--vscode-editor-font-family, monospace);
}

.property-content {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.property-content.menu-clickable {
  cursor: pointer;
}

.property-content.menu-clickable .property-name {
  cursor: pointer;
}

.expand-icon {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  transition: color 0.2s ease;
}

.expand-icon-placeholder {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: inline-block;
}

.expand-icon:hover {
  color: var(--accent-blue);
}

.expand-icon:disabled {
  color: var(--text-muted);
  cursor: default;
  opacity: 0.5;
}

.expand-icon:disabled:hover {
  color: var(--text-muted);
}

.property-name {
  flex: 1;
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.help-icon {
  width: 18px;
  height: 18px;
  border: 1px solid var(--border-color);
  border-radius: 50%;
  background-color: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.2s ease;
}

.help-icon:hover {
  background-color: var(--bg-hover);
  color: var(--text-primary);
}

.readonly-tag {
  padding: 2px 6px;
  border-radius: 4px;
  background-color: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 10px;
  letter-spacing: 0.5px;
}

.toggle-switch {
  position: relative;
  display: inline-block;
  width: 48px;
  height: 24px;
}

.toggle-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.toggle-slider {
  position: absolute;
  inset: 0;
  background-color: var(--bg-tertiary);
  border-radius: 24px;
  transition: all 0.3s ease;
  border: 1px solid var(--border-color);
}

.toggle-slider::before {
  position: absolute;
  content: "";
  height: 18px;
  width: 18px;
  left: 3px;
  top: 50%;
  transform: translateY(-50%);
  background-color: #ffffff;
  border-radius: 50%;
  transition: transform 0.3s ease;
}

.toggle-switch input:checked + .toggle-slider {
  background-color: var(--accent-blue);
  border-color: var(--accent-blue);
}

.toggle-switch input:checked + .toggle-slider::before {
  transform: translate(22px, -50%);
}

.toggle-switch input:disabled + .toggle-slider {
  background-color: var(--bg-tertiary);
  border-color: var(--border-color);
  cursor: not-allowed;
}

.toggle-switch input:disabled + .toggle-slider::before {
  background-color: var(--text-muted);
}

.text-input {
  background-color: var(--input-bg);
  border: 1px solid var(--input-border);
  border-radius: 4px;
  color: var(--text-primary);
  padding: 4px 10px;
  font-size: 13px;
  min-height: 28px;
  width: 100%;
  box-sizing: border-box;
  outline: none;
}

.string-input {
  flex: 0 0 auto;
  width: 200px;
  max-width: 280px;
}

.text-input:focus {
  border-color: var(--input-focus);
}

.text-input:disabled,
.select-input:disabled,
.number-arrows button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.select-input {
  background-color: var(--input-bg);
  border: 1px solid var(--input-border);
  border-radius: 4px;
  color: var(--text-primary);
  padding: 4px 28px 4px 10px;
  font-size: 13px;
  min-height: 28px;
  outline: none;
  appearance: none;
  background-image: linear-gradient(45deg, transparent 50%, var(--text-secondary) 50%), linear-gradient(135deg, var(--text-secondary) 50%, transparent 50%);
  background-position: calc(100% - 14px) calc(50% - 2px), calc(100% - 8px) calc(50% - 2px);
  background-size: 6px 6px, 6px 6px;
  background-repeat: no-repeat;
}

.number-input-wrapper,
.hex-input-wrapper {
  position: relative;
  width: 140px;
}

.number-arrows {
  position: absolute;
  right: 2px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.number-arrows button {
  width: 16px;
  height: 12px;
  border: none;
  background-color: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 10px;
  cursor: pointer;
  border-radius: 2px;
}

.number-arrows button:hover:not(:disabled) {
  background-color: var(--bg-hover);
  color: var(--text-primary);
}

.number-input {
  appearance: textfield;
  -moz-appearance: textfield;
  padding-right: 28px;
}

.number-input::-webkit-outer-spin-button,
.number-input::-webkit-inner-spin-button {
  margin: 0;
  -webkit-appearance: none;
}

.hex-input {
  padding-right: 28px;
}

.hex-input:invalid {
  border-color: var(--vscode-inputValidation-errorBorder);
}

.help-row {
  background-color: var(--bg-tertiary);
  border-left: 2px solid var(--accent-blue);
  margin: 0;
  padding: 12px 16px;
  color: var(--text-primary);
  font-size: 12px;
  line-height: 1.5;
}

.help-row ul {
  margin: 4px 0 0 18px;
  padding: 0;
}

.comment-text {
  color: var(--text-secondary);
  font-style: normal;
  line-height: 1.5;
  white-space: pre-wrap;
  font-family: var(--vscode-editor-font-family, monospace);
}

.plain-value {
  color: var(--text-primary);
}

.choice-control-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
}

.tristate-choice-members {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.tristate-member-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  cursor: pointer;
}
</style>
