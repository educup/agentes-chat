import type { Meta } from "@storybook/react-vite";
import { email } from "./email";

const meta = {
  title: "Email/Chat surfaces",
  tags: ["long-text"],
  parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;

export const SurfaceLinked = email("surface_linked");
export const SurfaceUnlinked = email("surface_unlinked");
export const SurfaceRequest = email("surface_request");
export const SurfaceShared = email("surface_shared");
export const SurfaceCode = email("surface_code");
export const SurfaceCodeAccount = email("surface_code_account");
export const SurfaceUnavailable = email("surface_unavailable");
