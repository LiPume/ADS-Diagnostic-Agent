import { lazy, Suspense } from "react";
import "../cockpit/cockpit.css";
import "./product.css";

const ApolloWorkspace = lazy(() => import("./ApolloWorkspace"));
const RoadApp = lazy(() => import("../App"));

export default function ProductRoot() {
  const apollo = new URLSearchParams(location.search).get("source") === "apollo";
  return (
    <Suspense fallback={<p role="status">{apollo ? "正在加载 Apollo 工作台…" : "正在加载驾驶舱…"}</p>}>
      {apollo ? <ApolloWorkspace /> : <RoadApp />}
    </Suspense>
  );
}
