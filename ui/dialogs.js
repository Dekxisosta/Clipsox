// Small questions: "are you sure?", and forms with a few fields.

import { el } from "./util.js";

function open(title, parts, okText) {
  return new Promise((resolve) => {
    const cancel = el("button", { textContent: "Cancel" });
    const form = el("form", { method: "dialog" }, el("h2", { id: "ask-title", textContent: title }), ...parts,
      el("div", { className: "dialog-actions" }, cancel, el("button", { type: "submit", value: "ok", textContent: okText })));
    const dialog = el("dialog", {}, form);
    dialog.setAttribute("aria-labelledby", "ask-title");
    cancel.onclick = () => dialog.close("");
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === "ok");
    };
    document.body.append(dialog);
    dialog.showModal();
    const first = form.querySelector("input[type=text]");
    (first ?? cancel).focus();
    first?.select();
  });
}

/** Asks before doing something. With `remind`, also offers to stop asking. */
export async function confirm({ title, text, ok, remind }) {
  const never = el("input", { type: "checkbox" });
  const parts = [el("p", { className: "muted", textContent: text })];
  if (remind) parts.push(el("label", { className: "check" }, never, "Don't remind me again"));
  return { yes: await open(title, parts, ok), never: never.checked };
}

/** Asks for some text. `fields` is { key: [label, value] }; null if cancelled. */
export async function ask(title, fields, ok = "Save") {
  const inputs = Object.entries(fields).map(([key, [label, value]]) => [key, label, el("input", { type: "text", value, maxLength: 200, spellcheck: false })]);
  const parts = inputs.map(([, label, input]) => el("label", { className: "field grow" }, label, input));
  if (!(await open(title, parts, ok))) return null;
  return Object.fromEntries(inputs.map(([key, , input]) => [key, input.value.trim()]));
}
