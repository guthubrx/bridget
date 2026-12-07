(function () {
  "use strict";
  var d = document.documentElement;
  var p = d.getAttribute("data-theme-pref") || "system";
  var m = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  d.setAttribute("data-theme", p === "light" ? "light" : (p === "dark" ? "dark" : (m ? "dark" : "light")));
  try {
    var g = window.localStorage.getItem("bridget.grammaire");
    d.setAttribute("data-grammaire", g === "bridget-lecture" ? "bridget-lecture" : "bridget-atelier");
  } catch (e) {
    d.setAttribute("data-grammaire", "bridget-atelier");
  }
  if (location.hash && location.hash.indexOf("#bt=") === 0) {
    try {
      sessionStorage.setItem("bridget_console_token", decodeURIComponent(location.hash.slice(4)));
    } catch (e) {}
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch (e) {}
  }
})();
