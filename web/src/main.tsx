import { createRoot } from "react-dom/client";

import App from "./app/app";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("web: missing #root element");

createRoot(root).render(<App />);
