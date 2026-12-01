import { lazy, Suspense } from "react";
import LegacyRoadApp from "../App";
import "./product.css";

const ApolloWorkspace = lazy(() => import("./ApolloWorkspace"));

export default function ProductRoot() {
  if (new URLSearchParams(location.search).get("source") !== "apollo")
    return <LegacyRoadApp />;
  return (
    <Suspense fallback={<p role="status">正在加载 Apollo 工作台…</p>}>
      <ApolloWorkspace />
    </Suspense>
  );
}
