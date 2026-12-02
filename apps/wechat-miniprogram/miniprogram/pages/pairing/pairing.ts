/**
 * Pairing page (route `pages/pairing/pairing`).
 *
 * Thin adapter: the admission rules, secret lifetime and claim state live in `./controller`.
 * This file only owns the two text inputs (the secret field is `password` and is emptied as soon
 * as the controller has accepted it) and forwards events.
 */

import { getPageRuntime, type DatasetEventLike, type InputEventLike } from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { createPairingController, type PairingController, type PairingPageData } from "./controller";

type PageData = PairingPageData & {
  readonly pairingIdField: string;
  readonly secretField: string;
  readonly manualExpanded: boolean;
};

Page({
  data: {
    stage: "idle",
    title: "",
    message: "",
    tone: "neutral",
    pairingId: "",
    hasCandidate: false,
    hostId: "",
    hostDisplayName: "",
    hasClaimedHost: false,
    canScan: false,
    canSubmit: false,
    canClaim: false,
    canRetry: false,
    canEnterHost: false,
    hasCredential: false,
    credentialMessage: "",
    relayBaseUrl: "",
    expiryHint: "",
    secretHint: "",
    claimLabel: "",
    showReset: false,
    pairingIdField: "",
    secretField: "",
    manualExpanded: false
  } as PageData,

  controller: null as PairingController | null,

  onLoad() {
    const session = getAppSession();
    this.controller = createPairingController({
      api: session.api,
      environment: session.environment,
      auth: session.auth,
      connection: session.connection,
      runtime: getPageRuntime(),
      setData: (data) => {
        if (data.stage === "error" && data.message.includes("手动输入")) {
          this.setData({ ...data, manualExpanded: true });
          return;
        }
        this.setData(data);
      }
    });
  },

  onShow() {
    this.controller?.start();
  },

  onHide() {
    this.controller?.stop();
    // Do not leave a typed secret sitting in page data after the page is hidden.
    this.setData({ secretField: "" });
  },

  onUnload() {
    this.controller?.dispose();
    this.controller = null;
    this.setData({ secretField: "", pairingIdField: "" });
  },

  onScan(_event: DatasetEventLike) {
    void this.controller?.scan();
  },

  onToggleManual(_event: DatasetEventLike) {
    this.setData({ manualExpanded: !this.data.manualExpanded });
  },

  onPairingIdInput(event: InputEventLike) {
    this.setData({ pairingIdField: typeof event.detail.value === "string" ? event.detail.value : "" });
  },

  onSecretInput(event: InputEventLike) {
    this.setData({ secretField: typeof event.detail.value === "string" ? event.detail.value : "" });
  },

  onSubmitManual(_event: DatasetEventLike) {
    const accepted = this.controller?.submitManual(this.data.pairingIdField, this.data.secretField) === true;
    if (accepted) {
      // The controller now owns the value in a closure; the page keeps no copy.
      this.setData({ secretField: "" });
    }
  },

  onClaim(_event: DatasetEventLike) {
    void this.controller?.claim();
  },

  onEnterHost(_event: DatasetEventLike) {
    this.controller?.enterHost();
  },

  onReset(_event: DatasetEventLike) {
    if (this.controller?.reset()) {
      this.setData({ pairingIdField: "", secretField: "" });
    }
  }
});
