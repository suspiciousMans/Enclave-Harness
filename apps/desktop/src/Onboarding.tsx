import { useState } from "react";
import { api, type Info } from "./api";
import { FolderPicker } from "./Folders";

const ONBOARDED = "enclave-onboarded";

const read = (): boolean => {
  try {
    return localStorage.getItem(ONBOARDED) === "1";
  } catch {
    return true; // storage blocked: do not show it on every launch
  }
};
const remember = () => {
  try {
    localStorage.setItem(ONBOARDED, "1");
  } catch {
    /* private window */
  }
};

export const needsOnboarding = () => !read();

/** First launch: what this is, a model to talk to, and the folder it works in. Three steps, all skippable. */
export function Onboarding(props: { info: Info; onDone: () => void; onChanged: () => void }) {
  const [step, setStep] = useState(0);
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const finish = () => (remember(), props.onDone());

  const saveKey = async () => {
    setError("");
    try {
      const cfg = await api.config();
      await api.saveConfig({ ...cfg, keys: { ...(cfg.keys ?? {}), ANTHROPIC_API_KEY: key.trim() } });
      setKey("");
      setSaved("Saved on this computer.");
      props.onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const chooseFolder = async (dir: string) => {
    setPicking(false);
    setError("");
    try {
      await api.saveConfig({ workspace: dir });
      props.onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-label="Welcome">
      <div className="modal">
        <div className="modal-head">
          <h2>{["Welcome to Enclave", "Pick a model", "Choose a folder"][step]}</h2>
          <span className="muted small">Step {step + 1} of 3</span>
        </div>
        {error && <div className="notice">{error}</div>}
        {step === 0 && (
          <section>
            <p>Enclave is a private AI agent for your work. It reads and writes files in one folder you choose, and it asks before it changes anything.</p>
            <p className="muted small">With a local model your files and chats never leave this computer. You can change any of this later in Settings.</p>
          </section>
        )}
        {step === 1 && (
          <section>
            <p>Local models run on this computer through Ollama, need no key, and keep everything private. Install Ollama and pull a model to use one. Cloud models need a key.</p>
            <label className="field">
              <span>Anthropic API key (optional, for cloud models)</span>
              <input className="input mono" type="password" placeholder="ANTHROPIC_API_KEY" value={key} onChange={(e) => setKey(e.target.value)} />
            </label>
            {key.trim() && (
              <button className="btn" onClick={() => void saveKey()}>
                Save key
              </button>
            )}
            {saved && <p className="muted small">{saved}</p>}
          </section>
        )}
        {step === 2 && (
          <section>
            <p>Enclave works inside this folder:</p>
            <p className="mono clip" title={props.info.workspace}>{props.info.workspace}</p>
            <button className="btn" onClick={() => setPicking(true)}>
              Choose another folder
            </button>
            {picking && <FolderPicker start={props.info.workspace} current={props.info.workspace} onPick={(d) => void chooseFolder(d)} onClose={() => setPicking(false)} />}
          </section>
        )}
        <div className="modal-foot">
          <button className="btn" onClick={finish}>
            Skip
          </button>
          <span className="spacer" />
          {step > 0 && (
            <button className="btn" onClick={() => setStep(step - 1)}>
              Back
            </button>
          )}
          <button className="btn primary" onClick={() => (step < 2 ? setStep(step + 1) : finish())}>
            {step < 2 ? "Next" : "Start"}
          </button>
        </div>
      </div>
    </div>
  );
}
