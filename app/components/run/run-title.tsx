import type { RefObject } from "react";
import { seaTitle } from "~/components/site/sea-page";
import { cn } from "~/lib/utils";

/** What Octo does while a run is going on, and once all of it arrived. */
export interface OctoScene {
  text: string;
  image: "carrying" | "arrived";
}

const SCENES = {
  carrying: {
    src: "/decorations/feature-card-2.svg",
    className: "bg-linear-to-b from-[#e3f7fe] via-[#b5e4fb] to-[#8ecdf6]",
  },
  arrived: {
    src: "/decorations/feature-card-3.svg",
    className: "bg-linear-to-b from-[#ffeef0] via-[#ffd0cf] via-42% to-[#dcb2ee]",
  },
};

/**
 * The title of a run, on a banner with Octo when there is a `scene`. The heading is the same element either way, so it
 * keeps the focus when the run starts or ends.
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
  const image = scene && SCENES[scene.image];
  return (
    <div
      className={cn(
        "mt-1.5 mb-4 md:mb-5",
        image && [
          // The same in dark mode, with violet text.
          "relative flex min-h-[148px] flex-col justify-center gap-2 overflow-hidden py-[18px] pr-[168px] pl-4 text-violet-500 max-md:-mx-4",
          "md:mt-3 md:mb-6 md:min-h-[196px] md:rounded-[14px] md:border md:border-border md:py-7 md:pr-[380px] md:pl-8",
          image.className,
        ],
      )}
    >
      <h1
        ref={ref}
        tabIndex={-1}
        className={cn(
          seaTitle,
          "break-words outline-none",
          image &&
            "relative text-[26px] leading-[30px] text-violet-500 md:text-[44px] md:leading-[48px] dark:text-violet-500",
        )}
      >
        {title}
      </h1>
      {scene && image && (
        <>
          <p className="relative text-[15px] leading-[22px] md:text-lg md:leading-[26px]">{scene.text}</p>
          <img
            src={image.src}
            alt=""
            width={484}
            height={333}
            className="absolute -right-[22px] -bottom-3.5 h-[150px] w-auto max-w-none md:right-9 md:h-[212px]"
          />
        </>
      )}
    </div>
  );
}
