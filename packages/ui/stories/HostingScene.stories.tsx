import type { Meta, StoryObj } from "@storybook/react-vite";
import { HostingScene, PlaceScene } from "../src/components/HostingScene";

const meta = {
  title: "Kit/Scenes/HostingScene",
  component: HostingScene,
  subcomponents: { PlaceScene },
  parameters: { layout: "centered" },
  args: { hosting: "cloud", shape: "band" },
} satisfies Meta<typeof HostingScene>;

export default meta;
type Story = StoryObj<typeof meta>;

// The scene is as tall as its parent (`height: 100%`) and has no height of its own: in a parent without one it is
// 0 px tall and draws nothing. The app gives the band a hero 148 px tall in a small dialog (440 px wide), a phone's
// width on a phone. By the window, not `100%`: the centered layout shrinks the story's root to the band itself.
const band = { width: "min(440px, 100vw - 32px)", height: 148 } as const;
const tall = { width: 220, height: 300 } as const;

export const CloudBand: Story = {
  name: "Cloud, band",
  render: (args) => (
    <div style={band}>
      <HostingScene {...args} />
    </div>
  ),
};
export const OwnServerBand: Story = { ...CloudBand, name: "Own server, band", args: { hosting: "own" } };
export const CloudTall: Story = {
  name: "Cloud, tall",
  args: { shape: "tall" },
  render: (args) => (
    <div style={tall}>
      <HostingScene {...args} />
    </div>
  ),
};
export const OwnServerTall: Story = { ...CloudTall, name: "Own server, tall", args: { hosting: "own", shape: "tall" } };
export const Places: Story = {
  render: () => (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, auto)", gap: 12 }}>
      {(
        [
          { place: "cloud" },
          { place: "here", computer: "mac" },
          { place: "here", computer: "windows" },
          { place: "here", computer: "linux" },
          { place: "box" },
        ] as const
      ).map((scene) => (
        <div key={`${scene.place} ${"computer" in scene ? scene.computer : ""}`} style={band}>
          <PlaceScene {...scene} shape="band" />
        </div>
      ))}
    </div>
  ),
};
export const PlaceTall: Story = {
  name: "Place, tall",
  render: () => (
    <div style={tall}>
      <PlaceScene place="cloud" shape="tall" />
    </div>
  ),
};
export const Narrow: Story = {
  render: () => (
    <div style={{ ...band, width: 280 }}>
      <HostingScene hosting="cloud" shape="band" />
    </div>
  ),
};
