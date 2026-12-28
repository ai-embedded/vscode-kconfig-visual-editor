/*
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
*/

export interface SelectWidthMetrics {

  paddingLeft: number;

  paddingRight: number;

  borderLeft: number;

  borderRight: number;

  arrowExtra: number;
}

export function computeSelectWidth(
  labels: string[],
  metrics: SelectWidthMetrics,
  measureFn: (text: string) => number,
  minWidth: number
): number {
  if (labels.length === 0) {
    return minWidth;
  }

  const maxLabelWidth = labels.reduce((max, text) => {
    return Math.max(max, measureFn(text));
  }, 0);

  const totalWidth = Math.ceil(
    maxLabelWidth +
      metrics.paddingLeft +
      metrics.paddingRight +
      metrics.borderLeft +
      metrics.borderRight +
      metrics.arrowExtra
  );

  return Math.max(minWidth, totalWidth);
}
