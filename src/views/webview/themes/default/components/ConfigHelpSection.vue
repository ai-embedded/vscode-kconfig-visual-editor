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

interface Props {
  config: Menu;
  displayValue?: unknown;
  showValue?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  displayValue: undefined,
  showValue: true,
});

function formatDefaultEntry(entry: { value: unknown; condition?: string }): string {
  const val = entry.value === undefined || entry.value === null ? "" : String(entry.value);
  return entry.condition ? `${val} if ${entry.condition}` : val;
}
</script>

<template>
  <div class="help-section">
    <p v-if="props.config.name" class="help-kconfig-title">
      <strong>Name:</strong> {{ props.config.name }}
    </p>

    <p v-if="props.config.prompt" class="help-kconfig-title">
      <strong>Prompt:</strong> {{ props.config.prompt }}
    </p>

    <p class="help-kconfig-title">
      <strong>Type:</strong> {{ props.config.type }}
    </p>

    <p v-if="props.showValue" class="help-kconfig-title">
      <strong>Value:</strong> {{ props.displayValue !== undefined ? props.displayValue : (props.config.value ?? "n") }}
    </p>

    <p v-if="props.config.range && props.config.range.length > 1" class="help-kconfig-title">
      <strong>Range:</strong> {{ props.config.range[0] }} - {{ props.config.range[1] }}
    </p>

    <div v-if="props.config.defaults && props.config.defaults.length > 0" class="help-kconfig-title">
      <strong>Defaults:</strong>
      <ul style="margin: 4px 0; padding-left: 20px;">
        <li v-for="(def, index) in props.config.defaults" :key="index">
          {{ formatDefaultEntry(def) }}
        </li>
      </ul>
    </div>

    <p v-if="props.config.selectInfo" class="help-kconfig-title">
      <strong>Selects:</strong> {{ props.config.selectInfo }}
    </p>

    <p v-if="props.config.selectedByInfo" class="help-kconfig-title">
      <strong>Selected by:</strong> {{ props.config.selectedByInfo }}
    </p>

    <p v-if="props.config.implyInfo" class="help-kconfig-title">
      <strong>Implies:</strong> {{ props.config.implyInfo }}
    </p>

    <div v-if="props.config.help" class="help-kconfig-title">
      <strong>Help:</strong>
      <div class="content help-content" v-html="props.config.help" />
    </div>

    <p v-if="props.config.directDepExpr" class="help-kconfig-title">
      <strong>Direct dependencies:</strong>
      <span v-if="props.config.directDepValue"> ({{ props.config.directDepValue }})</span>
      <br />
      {{ props.config.directDepExpr }}
    </p>

    <div class="help-kconfig-title">
      <p v-if="props.config.sourceFile && props.config.linenr">
        <strong>At:</strong> {{ props.config.sourceFile }}:{{ props.config.linenr }}
      </p>
      <p v-else-if="props.config.sourceFile">
        <strong>Source:</strong> {{ props.config.sourceFile }}
      </p>

      <p v-if="props.config.menuPath">
        <strong>Menu path:</strong> {{ props.config.menuPath }}
      </p>

      <div v-if="props.config.sourceFiles && props.config.sourceFiles.length > 0">
        <strong>Includes:</strong>
        <ul style="margin: 5px 0; padding-left: 20px;">
          <li v-for="(file, index) in props.config.sourceFiles" :key="index">{{ file }}</li>
        </ul>
      </div>
    </div>
  </div>
</template>
