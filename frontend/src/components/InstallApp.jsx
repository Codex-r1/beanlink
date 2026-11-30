import { useEffect, useState } from "react";

let installPrompt;
const installEvent = "beanlink-install-available";

window.addEventListener("appinstalled", () => {
  installPrompt = undefined;
  window.dispatchEvent(new Event(installEvent));
});

export default function InstallApp() {
  const [available, setAvailable] = useState(Boolean(installPrompt));
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    const updateInstall = () => setAvailable(Boolean(installPrompt));
    const updateNetwork = () => setOnline(navigator.onLine);
    window.addEventListener(installEvent, updateInstall);
    window.addEventListener("online", updateNetwork);
    window.addEventListener("offline", updateNetwork);
    updateInstall();
    updateNetwork();
    return () => {
      window.removeEventListener(installEvent, updateInstall);
      window.removeEventListener("online", updateNetwork);
      window.removeEventListener("offline", updateNetwork);
    };
  }, []);

  async function install() {
    const event = installPrompt;
    if (!event) return;
    installPrompt = undefined;
    window.dispatchEvent(new Event(installEvent));
    try {
      await event.prompt();
    } catch {
      // The browser can offer installation again on a later visit.
    }
  }

  return (
    <>
      {available && online && (
        <button type="button" className="agri-btn agri-btn-secondary shrink-0" onClick={install}>
          Install BeanLink
        </button>
      )}
      {!online && (
        <span role="status" className="text-xs">
          Offline. Reconnect for listings, recommendations and checkout.
        </span>
      )}
    </>
  );
}
