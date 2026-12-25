import { register } from "../i18n";

export const t = register("chat", {
  de: {
    placeholder: "Nachricht schreiben … (Umschalt+Enter: neue Zeile)",
    send: "Senden",
    empty: "Noch keine Nachrichten",
    loading: "Lade Nachrichten …",
    loadFailed: "Nachrichten konnten nicht geladen werden",
    sendFailed: "Nachricht konnte nicht gesendet werden",
    today: "Heute",
    yesterday: "Gestern",
    you: "Du",
  },
  en: {
    placeholder: "Write a message … (Shift+Enter: new line)",
    send: "Send",
    empty: "No messages yet",
    loading: "Loading messages …",
    loadFailed: "Could not load messages",
    sendFailed: "Could not send the message",
    today: "Today",
    yesterday: "Yesterday",
    you: "You",
  },
});
