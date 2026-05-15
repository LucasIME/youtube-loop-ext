"use strict";

const api = (typeof browser !== "undefined") ? browser : chrome;

const btn = document.getElementById("toggle");
const status = document.getElementById("status");

function render(enabled) {
  btn.textContent = enabled ? "Hide on this tab" : "Show on this tab";
  btn.classList.toggle("on", enabled);
  btn.classList.toggle("off", !enabled);
}

async function getEnabled() {
  const { myloopEnabled } = await api.storage.local.get({ myloopEnabled: false });
  return !!myloopEnabled;
}

async function setEnabled(v) {
  await api.storage.local.set({ myloopEnabled: !!v });
}

async function init() {
  render(await getEnabled());
  status.textContent = "Open a YouTube video to see the controls.";
}

btn.addEventListener("click", async () => {
  const next = !(await getEnabled());
  await setEnabled(next);
  render(next);
});

init();
