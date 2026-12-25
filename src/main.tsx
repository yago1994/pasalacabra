import "./devLog";
import "./platform/audioSession";
import ReactDOM from "react-dom/client";
import App from "./App";
import AccountProvider from "./account/AccountProvider";
import VoiceLab from "./components/VoiceLab";
import VolumeLab from "./components/VolumeLab";
import { isStagingMode } from "./env/getSpeechTokenUrl";
import "./index.css";
import "./App.css";

// Staging/dev only: ?voicelab opens the voice-tuning page instead of the game.
// ?volumelab compares ways of playing a question with the mic open.
const labs = import.meta.env.DEV || isStagingMode();
const params = new URLSearchParams(location.search);
const voiceLab = labs && params.has("voicelab");
const volumeLab = labs && params.has("volumelab");

ReactDOM.createRoot(document.getElementById("root")!).render(
  voiceLab ? (
    <VoiceLab />
  ) : volumeLab ? (
    <VolumeLab />
  ) : (
    <AccountProvider>
      <App />
    </AccountProvider>
  )
);
