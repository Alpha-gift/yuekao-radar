/* 新手指南页（guide.html）
 *
 * 只干一件事：把 [data-year] 填成当前年度。
 * 原来这块在首页，年份由 app.js 统一填；搬到独立页面后没理由为了一个数字
 * 去加载 6MB 的 jobs.js，所以单独读 2KB 的 filters.js 就够。
 *
 * 换年度时这里不用改——年份来自 data/filters.js 的 year 字段。
 */
(function () {
  'use strict';

  var F = window.__FILTERS || {};
  if (!F.year) return;

  Array.prototype.forEach.call(document.querySelectorAll('[data-year]'), function (el) {
    el.textContent = F.year;
  });
})();
