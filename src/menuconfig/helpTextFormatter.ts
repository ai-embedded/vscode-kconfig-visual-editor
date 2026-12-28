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

const middleTextBulletRegex = /(\n\n-)[\s\S]*(\n)/g;
const middleRegex = /(\n\n-)[\s\S]*?(\n\n)/g;

const linkRegex =
  /https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{2,256}\.[a-z]{2,4}\b((?:&amp;(?!#?\w*;)|[-a-zA-Z0-9@:%_+.~#?/=])*)/g;
const redTextRegex = /``(.*?)``/g;
const bulletPointStart = "\n\n-";
const bulletPointRegex = /\n-/g;
const newLineRegex = /\n\n/g;
const htmlEscapeRegex = /[&<>]/g;
const htmlEscapeMap: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};

export function escapeHtml(htmlString: any) {
  if (typeof htmlString !== "string" || htmlString === "") {
    return htmlString;
  }
  return htmlString.replace(htmlEscapeRegex, (char: string) => htmlEscapeMap[char]);
}

export function formatRedText(htmlString: any) {

  if (typeof htmlString !== "string" || htmlString === "") {
    return htmlString;
  }
  if (htmlString.indexOf("``") === -1) {
    return htmlString;
  }
  return htmlString.replace(redTextRegex, (_match: string, inner: string) => `<span>${inner}</span>`);
}

export function formatLinkText(htmlString: any) {

  if (!htmlString) {
    return htmlString;
  }
  if (typeof htmlString === "string" && htmlString.indexOf("http") === -1) {
    return htmlString;
  }
  return htmlString.replace(linkRegex, (link: string) => `<a href="${link}">${link}</a>`);
}

export function formatBulletPoint(htmlString: any) {

  if (typeof htmlString === "string" && htmlString.includes(bulletPointStart)) {

    middleRegex.lastIndex = 0;
    const middleMatch = middleRegex.exec(htmlString);
    if (
      middleMatch &&
      middleRegex.lastIndex !== htmlString.length &&
      htmlString.lastIndexOf("\n-") < middleRegex.lastIndex
    ) {

      return htmlString.replace(middleRegex, (bulletPoint: string) =>
        `${bulletPoint
          .replace(bulletPointStart, "<ul><li>")
          .replace(bulletPointRegex, "</li><li>")}</li></ul>`
      );
    }
  }
  return htmlString;
}

export function formatEndBulletPoint(htmlString: any) {

  if (typeof htmlString === "string" && htmlString.indexOf(bulletPointStart) > 0) {
    middleTextBulletRegex.lastIndex = 0;
    const match = middleTextBulletRegex.exec(htmlString);
    if (match === null || middleTextBulletRegex.lastIndex === htmlString.length) {
      const newHtmlString = `${htmlString
        .replace(bulletPointStart, "<ul><li>")
        .replace(bulletPointRegex, "</li><li>")}</li></ul>`;
      return newHtmlString;
    }
  }
  return htmlString;
}

export function formatNewLine(htmlString: any) {
  if (typeof htmlString !== "string" || htmlString.indexOf("\n\n") === -1) {
    return htmlString;
  }
  return htmlString.replace(newLineRegex, "<br><br>");
}

export function formatHelpText(helpString: any) {

  let newHelp = escapeHtml(helpString);
  newHelp = formatBulletPoint(newHelp);
  newHelp = formatEndBulletPoint(newHelp);
  newHelp = formatRedText(newHelp);
  newHelp = formatLinkText(newHelp);
  newHelp = formatNewLine(newHelp);
  return newHelp;
}