import type { RefObject } from "react";
import { seaTitle } from "~/components/site/sea-page";
import { cn } from "~/lib/utils";

/** What Octo does before a run, while it is going on or stopped, and once it is over. */
export interface OctoScene {
  text: string;
  state: keyof typeof BACKGROUNDS;
}

const SEA =
  "bg-linear-to-b from-[#e3f7fe] via-[#b5e4fb] to-[#8ecdf6] dark:from-[#2f2a8c] dark:via-[#3557b8] dark:to-[#4f93dc]";

const BACKGROUNDS = {
  ready: SEA,
  carrying: SEA,
  stopped: SEA,
  arrived:
    "bg-linear-to-b from-[#ffeef0] via-[#ffd0cf] via-42% to-[#dcb2ee] dark:from-[#2a0c4c] dark:via-[#43198a] dark:to-[#7a4be0]",
};

/**
 * The title of a run, on a banner with the portal when there is a `scene`. The heading is the same element either way,
 * so it keeps the focus when the run starts or ends.
 */
export function RunTitle({
  title,
  scene,
  ref,
}: {
  title: string;
  scene?: OctoScene;
  ref: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <div
      className={cn(
        "mt-1.5 mb-4 md:mb-5",
        scene && [
          "relative flex min-h-[148px] flex-col justify-center gap-2 overflow-hidden py-[18px] pr-[168px] pl-4 text-violet-500 max-md:-mx-4 dark:text-white",
          "md:mt-3 md:mb-6 md:min-h-[196px] md:rounded-[14px] md:border md:border-border md:py-7 md:pr-[380px] md:pl-8",
          BACKGROUNDS[scene.state],
        ],
      )}
    >
      <h1
        ref={ref}
        tabIndex={-1}
        className={cn(
          seaTitle,
          "break-words outline-none",
          scene &&
            "relative text-[26px] leading-[30px] text-violet-500 md:text-[44px] md:leading-[48px] dark:text-white",
        )}
      >
        {title}
      </h1>
      {scene && (
        <>
          <p className="relative text-[15px] leading-[22px] md:text-lg md:leading-[26px]">{scene.text}</p>
          <img
            // The token in the portal turns while something is going on: the file does that for this fragment.
            src={`/decorations/octo-portal.svg${scene.state === "carrying" ? "#turning" : ""}`}
            alt=""
            width={484}
            height={333}
            className="absolute -right-[22px] -bottom-2 h-[138px] w-auto max-w-none md:right-9 md:-bottom-1.5 md:h-[186px]"
          />
        </>
      )}
    </div>
  );
}
