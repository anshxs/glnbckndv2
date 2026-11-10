import Image from "next/image";


export default function Home() {
  return (
    <main className="min-h-screen bg-black text-foreground flex font-mono flex-col">
      <section className="flex flex-1 items-center justify-center px-6">
        <div className="max-w-lg w-full">
          <div className="flex items-center gap-2 mb-8">
            <span className="h-2 w-2 rounded-full bg-green-500" />
            <span className="text-xs text-muted-foreground font-mono">
              YOU FOUND THE BACKEND
            </span>
          </div>

          <h1 className="text-4xl sm:text-5xl font-semibold tracking-tight">
            Well, hello there.
          </h1>

          <p className="mt-5 text-muted-foreground leading-7 text-[15px]">
            We figured you might end up here while inspecting our app.
            Appreciate the curiosity.
          </p>

          <p className="mt-3 text-muted-foreground leading-7 text-[15px]">
            Now, go find some bugs. If you discover something,
            we'd love to hear about it.
          </p>

          <div className="mt-8 bg-[#141414] rounded-3xl p-4 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground mb-1">
                Responsible disclosure
              </p>
              <a
                href="mailto:hello@glennesports.app?subject=Bug%20Report"
                className="text-sm font-medium hover:underline underline-offset-4"
              >
                hello@glennesports.app
              </a>
            </div>

            <a
              href="mailto:hello@glennesports.app?subject=Bug%20Report"
              className="text-sm bg-black rounded-xl px-3 py-2 hover:bg-muted transition-colors shrink-0"
            >
              Report bug ↗
            </a>
          </div>

          <p className="mt-4 text-xs text-amber-500">
            Valid findings may be eligible for rewards.
          </p>
        </div>
      </section>
    </main>
  );
}
