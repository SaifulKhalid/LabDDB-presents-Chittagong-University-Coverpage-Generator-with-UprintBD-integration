/* =============================================================================
   admin.js — Chittagong University Admin Panel Controller
   Full CRUD operations with Firebase Realtime Database
   ============================================================================= */
(function (global) {
  'use strict';

  // Firebase config lives in js/labddb-config.js — one file for every page.
  var firebaseConfig = (global.LabDDB && global.LabDDB.dataConfig) || null;

  var db = null;
  var coursesData = {};
  var studentsData = {};
  var currentEditCourseKey = null;
  var currentEditStudentKey = null;

  // ---- DOM Lookup Helper ----------------------------------------------------
  var domCache = {};
  function qs(id) {
    if (!id) return null;
    if (!domCache[id] || !domCache[id].isConnected) {
      domCache[id] = document.getElementById(id);
    }
    return domCache[id];
  }

  // ---- Toast Notification ---------------------------------------------------
  function showToast(message, icon) {
    var container = qs('toastContainer');
    if (!container) return;
    var toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = (icon ? '<span>' + icon + '</span> ' : '') + '<span>' + esc(message) + '</span>';
    container.appendChild(toast);
    setTimeout(function () {
      toast.style.transition = 'opacity 0.2s, transform 0.2s';
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 200);
    }, 2800);
  }

  function esc(s) {
    if (!s) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // ---- Theme Engine ---------------------------------------------------------
  function initTheme() {
    var saved = localStorage.getItem('cu_app_theme');
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var theme = saved || (prefersDark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);

    var toggleBtn = qs('themeToggleBtn');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function () {
        var curr = document.documentElement.getAttribute('data-theme') || 'light';
        var next = curr === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem('cu_app_theme', next);
      });
    }
  }

  // ---- Tab Switching --------------------------------------------------------
  function initTabs() {
    var nav = qs('adminTabsNav');
    if (!nav) return;

    nav.addEventListener('click', function (e) {
      var btn = e.target.closest('.admin-tab-btn');
      if (!btn) return;
      var targetTab = btn.getAttribute('data-tab');
      switchTab(targetTab);
    });
  }

  function switchTab(tabId) {
    document.querySelectorAll('.admin-tab-btn').forEach(function (b) {
      var isSelected = b.getAttribute('data-tab') === tabId;
      b.classList.toggle('active', isSelected);
      b.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });

    document.querySelectorAll('.admin-tab-pane').forEach(function (p) {
      p.classList.remove('active');
    });

    var paneMap = {
      viewCourses: 'paneViewCourses',
      addCourse: 'paneAddCourse',
      editCourse: 'paneEditCourse',
      viewStudents: 'paneViewStudents',
      addStudent: 'paneAddStudent',
      editStudent: 'paneEditStudent',
      assignmentManagement: 'paneAssignmentManagement',
    };

    var pane = qs(paneMap[tabId]);
    if (pane) pane.classList.add('active');
  }

  // ---- Shared catalogue (LabDDB API) ----------------------------------------
  // The catalogue moved into the shared LabDDB database. This panel reads it
  // through the API and no longer writes: editing lives in the LabDDB admin
  // panel, which has the sign-in, the roles and the audit trail for it.
  var EDITOR_URL = 'https://labddb.tech/admin/';
  var departmentCodesByLabel = {};
  var departmentNamesByCode = {};

  /**
   * Saves through the shared catalogue, signed in as the editor. Add and edit
   * only: removing a course, experiment, assignment or student belongs to the
   * master admin panel, so nothing here can delete.
   */
  function catalogueWrite(path, method, body) {
    var auth = global.LabDDB && global.LabDDB.auth;
    var send = auth && auth.fetch;
    if (!send) {
      return Promise.reject(new Error('Sign in with an administrator account to save changes.'));
    }
    return send.call(auth, path, {
      method: method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /**
   * The forms carry department names; the API keys on department codes. The
   * departments list is read once so a code appears even before any course in
   * that department exists.
   */
  function departmentCode(label) {
    var key = String(label || '').trim();
    if (!key) return '';
    if (departmentCodesByLabel[key]) return departmentCodesByLabel[key];
    var keys = Object.keys(coursesData);
    for (var i = 0; i < keys.length; i += 1) {
      var c = coursesData[keys[i]];
      if (c && (c.department === key || c.departmentCode === key)) return c.departmentCode || key;
    }
    return key;
  }

  function loadDepartmentCodes() {
    var api = global.LabDDB && global.LabDDB.catalogueApi;
    if (!api || !api.departments) return Promise.resolve();
    return api.departments().then(function (data) {
      var list = (data && data.departments) || data || [];
      list.forEach(function (d) {
        if (!d) return;
        if (d.name) departmentCodesByLabel[d.name] = d.code;
        if (d.code) {
          departmentCodesByLabel[d.code] = d.code;
          if (d.name) departmentNamesByCode[d.code] = d.name;
        }
      });
    }).catch(function () {});
  }

  function facultyPayload(list) {
    return (list || []).map(function (f) {
      return { name: f.name, designation: f.designation || '', department_code: departmentCode(f.department) };
    });
  }

  function saveFaculty(courseId, list) {
    if (!courseId || !list || !list.length) return Promise.resolve();
    return catalogueWrite('/api/admin/academic/courses/' + courseId + '/faculty', 'PUT', {
      members: facultyPayload(list),
    });
  }

  function departmentName(code) {
    return departmentNamesByCode[code] || departmentCodesByLabel[code] || code || '';
  }

  /**
   * The directory is admin-only, so it fills in after sign-in and stays empty for
   * everyone else. The editor and the metric come from the same read.
   */
  function loadStudents() {
    var grid = qs('studentCatalogGrid');
    if (grid) grid.innerHTML = '<p class="admin-empty-state">Loading the student directory…</p>';
    catalogueWrite('/api/admin/academic/students?limit=500', 'GET').then(function (data) {
      studentsData = {};
      ((data && data.students) || []).forEach(function (row) {
        studentsData[row.roll] = {
          studentId: row.roll,
          fullName: row.full_name || '',
          department: departmentName(row.department_code),
          session: row.session_label || '',
        };
      });
      updateStudentsMetrics();
      renderStudentsCatalog();
      populateStudentSelects();
    }).catch(function () {
      studentsData = {};
      if (grid) {
        grid.innerHTML = '<p class="admin-empty-state">Sign in as an administrator to see the student directory.</p>';
      }
      updateStudentsMetrics();
      populateStudentSelects();
    });
  }

  function courseIdFor(code) {
    var c = coursesData[code];
    return (c && c.id) || '';
  }

  function reloadCatalogue() {
    var api = global.LabDDB && global.LabDDB.catalogueApi;
    if (!api) return Promise.resolve();
    return api.load({ fresh: true }).then(function (data) {
      coursesData = data.courses || {};
      updateCoursesMetrics();
      renderCoursesCatalog();
      populateCourseSelects();
      renderGlobalAssignments();
      if (currentEditCourseKey && coursesData[currentEditCourseKey]) {
        loadCourseIntoEditForm(currentEditCourseKey);
      }
    });
  }

  function setStatus(text, up) {
    var dot = qs('dbDot');
    var label = qs('dbStatusText');
    if (dot) dot.className = up ? 'pulse-dot up' : 'pulse-dot down';
    if (label) label.textContent = text;
  }

  function initCatalogue() {
    var api = global.LabDDB && global.LabDDB.catalogueApi;
    if (!api) {
      setStatus('Catalogue API missing', false);
      return;
    }
    db = null;
    loadDepartmentCodes();
    setStatus('Shared catalog', true);

    api.load({ fresh: true }).then(function (data) {
      coursesData = data.courses || {};
      updateCoursesMetrics();
      renderCoursesCatalog();
      populateCourseSelects();
      renderGlobalAssignments();
      if (currentEditCourseKey && coursesData[currentEditCourseKey]) {
        loadCourseIntoEditForm(currentEditCourseKey);
      }
      var count = api.coverCount();
      var el = qs('metricTotalGenerated');
      if (el) el.textContent = count.toLocaleString();
      var elBadge = document.getElementById('coverpageLiveCount');
      if (elBadge) {
        elBadge.textContent = count > 0
          ? '⚡ ' + count.toLocaleString() + ' covers generated'
          : '⚡ Live CU Synced';
      }
    }).catch(function (err) {
      console.error('[Catalogue] load error:', err);
      setStatus('Catalogue unreachable', false);
      showToast('Could not load the catalogue: ' + err.message, '❌');
    });

    loadStudents();
  }

  function updateCoursesMetrics() {
    var keys = Object.keys(coursesData);
    var labCount = 0;
    keys.forEach(function (k) {
      var c = coursesData[k];
      if ((c.courseType || 'lab') === 'lab' || (c.experiments && c.experiments.length)) {
        labCount++;
      }
    });

    var totalEl = qs('metricTotalCourses');
    var labEl = qs('metricTotalLabs');
    if (totalEl) totalEl.textContent = keys.length;
    if (labEl) labEl.textContent = labCount;
  }

  function updateStudentsMetrics() {
    var el = qs('metricTotalStudents');
    if (!el) return;
    var count = Object.keys(studentsData || {}).length;
    el.textContent = count ? String(count) : '—';
  }

  // ---- COURSES TAB ----------------------------------------------------------
  function renderCoursesCatalog(filterQuery) {
    var container = qs('courseCatalogGrid');
    if (!container) return;

    var keys = Object.keys(coursesData);
    if (!keys.length) {
      container.innerHTML = '<div class="admin-empty-state"><p>No courses registered yet. Click "Add Course" to create one.</p></div>';
      return;
    }

    var q = (filterQuery || '').toLowerCase().trim();
    var filtered = keys.filter(function (k) {
      var c = coursesData[k];
      var code = (c.courseCode || k).toLowerCase();
      var title = (c.courseTitle || '').toLowerCase();
      var dept = (c.department || '').toLowerCase();
      return !q || code.includes(q) || title.includes(q) || dept.includes(q);
    });

    if (!filtered.length) {
      container.innerHTML = '<div class="admin-empty-state"><p>No courses matching "' + esc(filterQuery) + '".</p></div>';
      return;
    }

    filtered.sort();
    var html = '';
    filtered.forEach(function (k) {
      var c = coursesData[k];
      var code = c.courseCode || k;
      var title = c.courseTitle || 'Untitled Course';
      var dept = c.department || 'EEE';
      var isLab = (c.courseType || 'lab') === 'lab';
      var faculty = Array.isArray(c.facultyMembers) ? c.facultyMembers : (c.teacher ? [c.teacher] : []);
      var exps = Array.isArray(c.experiments) ? c.experiments : [];
      var assignments = c.assignments ? Object.keys(c.assignments) : [];

      html +=
        '<div class="catalog-item-card" data-course-code="' + esc(code) + '">' +
        '  <div>' +
        '    <div class="item-card-top">' +
        '      <span class="item-code-badge">' + esc(code) + '</span>' +
        '      <span class="item-type-badge ' + (isLab ? 'lab' : 'theory') + '">' + (isLab ? 'Lab Course' : 'Theory Course') + '</span>' +
        '    </div>' +
        '    <h3 class="item-card-title">' + esc(title) + '</h3>' +
        '    <div class="item-card-meta">' +
        '      <span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:-1px; margin-right:3px;"><path d="M3 21h18"></path><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"></path></svg>' + esc(dept) + '</span>' +
        '      <span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:-1px; margin-right:3px;"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>' + faculty.length + ' Faculty</span>' +
        (isLab
          ? '      <span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:-1px; margin-right:3px;"><path d="M10 2v7.31"></path><path d="M14 9.3V2"></path><path d="M8.5 2h7"></path><path d="M14 9.3a6.5 6.5 0 1 1-4 0"></path><path d="M5.52 16h12.96"></path></svg>' + exps.length + ' Exp' + (exps.length === 1 ? '' : 's') + '</span>'
          : '      <span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:-1px; margin-right:3px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>' + assignments.length + ' Assignment' + (assignments.length === 1 ? '' : 's') + '</span>') +
        '    </div>' +
        '  </div>' +
        '  <div class="item-card-actions">' +
        '    <button type="button" class="btn-small-action edit-course-trigger" data-code="' + esc(code) + '"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>Edit</button>' +
        '  </div>' +
        '</div>';
    });

    container.innerHTML = html;

    // Attach card actions
    container.querySelectorAll('.edit-course-trigger').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var code = this.getAttribute('data-code');
        openCourseEditor(code);
      });
    });

  }

  // Official Chittagong University Faculties & 48 Departments
  var CU_FACULTIES = [
    {
      faculty: 'Faculty of Engineering',
      departments: [
        'Electrical and Electronic Engineering',
        'Computer Science & Engineering',
      ],
    },
    {
      faculty: 'Faculty of Science',
      departments: [
        'Physics',
        'Chemistry',
        'Mathematics',
        'Statistics',
        'Applied Chemistry and Chemical Engineering',
        'Forestry and Environmental Sciences',
        'Jamal Nazrul Islam Center for Advanced Research (JNICAR)',
      ],
    },
    {
      faculty: 'Faculty of Arts and Humanities',
      departments: [
        'Bangla',
        'English',
        'History',
        'Philosophy',
        'Islamic History and Culture',
        'Arabic',
        'Islamic Studies',
        'Dramatics',
        'Institute of Modern Languages',
        'Institute of Fine Arts',
        'Persian Language & Literature',
        'Pali',
        'Sanskrit',
        'Music',
        'Bangladesh Studies',
      ],
    },
    {
      faculty: 'Faculty of Business Administration',
      departments: [
        'Accounting',
        'Management',
        'Finance',
        'Marketing',
        'Human Resource Management',
        'Banking and Insurance',
        'Chittagong University Center for Business Administration',
        'Bureau of Business Research',
      ],
    },
    {
      faculty: 'Faculty of Social Sciences',
      departments: [
        'Economics',
        'Political Science',
        'Sociology',
        'Public Administration',
        'Anthropology',
        'International Relations',
        'Communication and Journalism',
        'Criminology and Police Science',
        'Development Studies',
        'Social Science Research Center',
      ],
    },
    {
      faculty: 'Faculty of Biological Sciences',
      departments: [
        'Zoology',
        'Botany',
        'Geography and Environmental Studies',
        'Biochemistry and Molecular Biology',
        'Microbiology',
        'Soil Science',
        'Genetic Engineering and Biotechnology',
        'Psychology',
        'Pharmacy',
      ],
    },
    {
      faculty: 'Faculty of Law',
      departments: [
        'Law',
      ],
    },
    {
      faculty: 'Faculty of Education',
      departments: [
        'Physical Education and Sports Science',
        'Institute of Education and Research',
      ],
    },
    {
      faculty: 'Faculty of Marine Sciences and Fisheries',
      departments: [
        'Marine Sciences',
        'Oceanography',
        'Fisheries',
      ],
    },
    {
      faculty: 'Faculty of Medicine',
      departments: [
        'Paediatrics',
        'Community Ophthalmology',
      ],
    },
  ];

  var CU_DESIGNATIONS = [
    'Professor',
    'Associate Professor',
    'Assistant Professor',
    'Lecturer',
    'Professor & Chairman',
    'Professor & Head',
    'Associate Professor & Head',
    'Assistant Professor & Head',
    'Adjunct Faculty',
  ];

  function normalizeDepartment(d) {
    if (!d) return '';
    var lower = d.toLowerCase().replace(/^dept\.\s*of\s*/i, '').replace(/^department\s*of\s*/i, '').trim();
    if (lower === 'eee') return 'Electrical and Electronic Engineering';
    if (lower === 'cse') return 'Computer Science & Engineering';
    return d.trim();
  }

  function buildDepartmentOptionsHtml(selectedVal) {
    var sVal = (selectedVal || '').trim();
    var norm = normalizeDepartment(sVal);
    var isMatched = false;
    var html = '';

    CU_FACULTIES.forEach(function (g) {
      html += '<optgroup label="' + esc(g.faculty) + '">';
      g.departments.forEach(function (d) {
        var isSelected = false;
        if (!isMatched && (d.toLowerCase() === norm.toLowerCase() || d.toLowerCase() === sVal.toLowerCase())) {
          isSelected = true;
          isMatched = true;
        }
        html += '<option value="' + esc(d) + '"' + (isSelected ? ' selected' : '') + '>' + esc(d) + '</option>';
      });
      html += '</optgroup>';
    });

    var isOther = Boolean(sVal && !isMatched);
    html += '<option value="__OTHER__"' + (isOther ? ' selected' : '') + '>Other / Custom Department…</option>';
    return { html: html, isOther: isOther, customVal: isOther ? sVal : '' };
  }

  function buildDesignationOptionsHtml(selectedVal) {
    var sVal = (selectedVal || '').trim();
    var isMatched = false;
    var html = '';

    CU_DESIGNATIONS.forEach(function (desig) {
      var isSelected = false;
      if (!isMatched && desig.toLowerCase() === sVal.toLowerCase()) {
        isSelected = true;
        isMatched = true;
      }
      html += '<option value="' + esc(desig) + '"' + (isSelected ? ' selected' : '') + '>' + esc(desig) + '</option>';
    });

    var isOther = Boolean(sVal && !isMatched);
    html += '<option value="__OTHER__"' + (isOther ? ' selected' : '') + '>Other / Custom Designation…</option>';
    return { html: html, isOther: isOther, customVal: isOther ? sVal : '' };
  }

  function populateAllDepartmentSelects() {
    ['addCourseDept', 'editCourseDept', 'addStudentDept', 'editStudentDept'].forEach(function (id) {
      var sel = qs(id);
      if (!sel) return;
      var curVal = sel.value;
      var optInfo = buildDepartmentOptionsHtml(curVal || 'Electrical and Electronic Engineering');
      sel.innerHTML = optInfo.html;
    });
  }

  // Dynamic Faculty Row Helper
  function createFacultyRow(fData) {
    var f = fData || {};
    var row = document.createElement('div');
    row.className = 'faculty-form-row';

    var desigVal = f.designation || f.title || 'Professor';
    var deptVal = f.department || 'Electrical and Electronic Engineering';

    var desigInfo = buildDesignationOptionsHtml(desigVal);
    var deptInfo = buildDepartmentOptionsHtml(deptVal);

    row.innerHTML =
      '<div class="fm-field-col">' +
        '<input type="text" class="form-input fm-name" placeholder="Faculty Name (e.g. Dr. Md. Rahman)" value="' + esc(f.name || '') + '" />' +
      '</div>' +
      '<div class="fm-field-col">' +
        '<select class="form-input fm-desig-select">' + desigInfo.html + '</select>' +
        '<input type="text" class="form-input fm-desig-custom" placeholder="Type designation" value="' + esc(desigInfo.customVal) + '" style="margin-top:6px; display:' + (desigInfo.isOther ? 'block' : 'none') + ';" />' +
      '</div>' +
      '<div class="fm-field-col">' +
        '<select class="form-input fm-dept-select">' + deptInfo.html + '</select>' +
        '<input type="text" class="form-input fm-dept-custom" placeholder="Type dept (e.g. Dept. of ME)" value="' + esc(deptInfo.customVal) + '" style="margin-top:6px; display:' + (deptInfo.isOther ? 'block' : 'none') + ';" />' +
      '</div>';

    var desigSelect = row.querySelector('.fm-desig-select');
    var desigCustom = row.querySelector('.fm-desig-custom');
    var deptSelect = row.querySelector('.fm-dept-select');
    var deptCustom = row.querySelector('.fm-dept-custom');

    desigSelect.addEventListener('change', function () {
      if (this.value === '__OTHER__') {
        desigCustom.style.display = 'block';
        desigCustom.focus();
      } else {
        desigCustom.style.display = 'none';
      }
    });

    deptSelect.addEventListener('change', function () {
      if (this.value === '__OTHER__') {
        deptCustom.style.display = 'block';
        deptCustom.focus();
      } else {
        deptCustom.style.display = 'none';
      }
    });

    return row;
  }

  function getFacultyFromRow(r) {
    var name = (r.querySelector('.fm-name') ? r.querySelector('.fm-name').value : '').trim();
    var desigSelect = r.querySelector('.fm-desig-select');
    var desigCustom = r.querySelector('.fm-desig-custom');
    var desig = '';
    if (desigSelect) {
      desig = desigSelect.value === '__OTHER__' ? (desigCustom ? desigCustom.value.trim() : '') : desigSelect.value.trim();
    }
    if (!desig) desig = 'Faculty Member';

    var deptSelect = r.querySelector('.fm-dept-select');
    var deptCustom = r.querySelector('.fm-dept-custom');
    var fDept = '';
    if (deptSelect) {
      fDept = deptSelect.value === '__OTHER__' ? (deptCustom ? deptCustom.value.trim() : '') : deptSelect.value.trim();
    }
    if (!fDept) fDept = 'Electrical and Electronic Engineering';

    return { name: name, designation: desig, department: fDept };
  }

  function auditCatalogueAction(action, entity, metadata) {
    var auth = global.LabDDB && global.LabDDB.auth;
    if (auth && auth.logActivity) {
      auth.logActivity(action, entity, metadata);
    }
  }

  function getEditorIdentity() {
    var auth = global.LabDDB && global.LabDDB.auth;
    return (auth && auth.user && (auth.user.email || auth.user.uid)) || 'authenticated-student';
  }


  // ---- ADD COURSE -----------------------------------------------------------
  function initAddCourse() {
    var container = qs('addFacultyContainer');
    var addFmBtn = qs('addMoreFacultyBtn');
    var form = qs('addCourseForm');

    if (container && addFmBtn) {
      // Default 1 faculty member
      container.appendChild(createFacultyRow({ name: '', designation: 'Professor', department: 'Electrical and Electronic Engineering' }));

      addFmBtn.addEventListener('click', function () {
        if (container.children.length < 4) {
          var defaultDept = qs('addCourseDept') ? qs('addCourseDept').value : 'Electrical and Electronic Engineering';
          container.appendChild(createFacultyRow({ name: '', designation: 'Assistant Professor', department: defaultDept }));
        } else {
          showToast('Maximum 4 faculty members allowed', '⚠️');
        }
      });
    }

    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var code = qs('addCourseCode').value.trim().toUpperCase().replace(/\s+/g, '');
        var title = qs('addCourseTitle').value.trim();
        var dept = qs('addCourseDept').value;
        var type = qs('addCourseType').value;
        var sem = qs('addSemesterText').value.trim();

        if (!code || !title) {
          showToast('Please fill in Course Code and Title', '⚠️');
          return;
        }

        // Collect faculty members
        var facultyList = [];
        container.querySelectorAll('.faculty-form-row').forEach(function (r) {
          var fm = getFacultyFromRow(r);
          if (fm.name) {
            facultyList.push(fm);
          }
        });

        var createdId = '';
        catalogueWrite('/api/admin/academic/courses', 'POST', {
          department_code: departmentCode(dept),
          code: code,
          title: title,
          course_type: type === 'theory' ? 'theory' : 'lab',
          semester_text: sem,
        }).then(function (res) {
          createdId = (res && res.course && res.course.id) || '';
          return saveFaculty(createdId, facultyList);
        }).then(function () {
          if (!createdId || type !== 'lab') return null;
          return catalogueWrite('/api/admin/academic/courses/' + createdId + '/experiments', 'POST', {
            number_text: '01',
            title: 'Introductory Experiment',
          });
        }).then(reloadCatalogue).then(function () {
          showToast('Course ' + code + ' added successfully!', '✓');
          auditCatalogueAction('COURSE_CREATED', { type: 'course', id: code }, {
            courseCode: code,
            courseTitle: title,
            department: dept,
            courseType: type,
          });
          form.reset();
          container.innerHTML = '';
          container.appendChild(createFacultyRow({ name: '', designation: 'Professor', department: 'Electrical and Electronic Engineering' }));
          switchTab('viewCourses');
        }).catch(function (err) {
          console.error(err);
          showToast('Failed to add course: ' + err.message, '❌');
        });
      });
    }
  }

  // ---- EDIT COURSE ----------------------------------------------------------
  function populateCourseSelects() {
    var select = qs('selectCourseToEdit');
    if (!select) return;

    var currentVal = select.value;
    select.innerHTML = '<option value="">Choose a course to edit…</option>';

    var keys = Object.keys(coursesData).sort();
    keys.forEach(function (k) {
      var c = coursesData[k];
      var opt = document.createElement('option');
      opt.value = k;
      opt.textContent = (c.courseCode || k) + ' — ' + (c.courseTitle || 'Untitled');
      select.appendChild(opt);
    });

    if (currentVal && coursesData[currentVal]) {
      select.value = currentVal;
    }
  }

  function openCourseEditor(code) {
    switchTab('editCourse');
    var select = qs('selectCourseToEdit');
    if (select) {
      select.value = code;
      loadCourseIntoEditForm(code);
    }
  }

  function loadCourseIntoEditForm(code) {
    var c = coursesData[code];
    if (!c) return;
    currentEditCourseKey = code;

    var form = qs('editCourseForm');
    if (!form) return;
    form.style.display = 'block';

    qs('editCourseCode').value = c.courseCode || code;
    qs('editCourseTitle').value = c.courseTitle || '';
    qs('editCourseDept').value = c.department || 'Electrical and Electronic Engineering';
    qs('editCourseType').value = c.courseType || 'lab';
    qs('editSemesterText').value = c.semesterText || '';

    // Faculty members
    var container = qs('editFacultyContainer');
    container.innerHTML = '';
    var faculty = Array.isArray(c.facultyMembers) ? c.facultyMembers : (c.teacher ? [c.teacher] : []);
    if (faculty.length) {
      faculty.forEach(function (f) {
        container.appendChild(createFacultyRow(f));
      });
    } else {
      var courseDept = c.department || 'Electrical and Electronic Engineering';
      container.appendChild(createFacultyRow({ name: '', designation: 'Professor', department: courseDept }));
    }

    // Sub-sections
    var isLab = (c.courseType || 'lab') === 'lab';
    var expSection = qs('subExperimentsSection');
    var assignSection = qs('subAssignmentsSection');

    if (expSection) {
      expSection.style.display = isLab ? 'block' : 'none';
      renderCourseExperimentsList(code, c.experiments || []);
    }
    if (assignSection) {
      assignSection.style.display = !isLab || c.assignments ? 'block' : 'none';
      renderCourseAssignmentsList(code, c.assignments || {});
    }
  }

  function initEditCourse() {
    var select = qs('selectCourseToEdit');
    if (select) {
      select.addEventListener('change', function () {
        if (this.value) {
          loadCourseIntoEditForm(this.value);
        } else {
          var form = qs('editCourseForm');
          if (form) form.style.display = 'none';
          qs('subExperimentsSection').style.display = 'none';
          qs('subAssignmentsSection').style.display = 'none';
        }
      });
    }

    var addFmBtn = qs('editMoreFacultyBtn');
    var container = qs('editFacultyContainer');
    if (addFmBtn && container) {
      addFmBtn.addEventListener('click', function () {
        if (container.children.length < 4) {
          var defaultDept = qs('editCourseDept') ? qs('editCourseDept').value : 'Electrical and Electronic Engineering';
          container.appendChild(createFacultyRow({ name: '', designation: 'Assistant Professor', department: defaultDept }));
        } else {
          showToast('Maximum 4 faculty members allowed', '⚠️');
        }
      });
    }

    var form = qs('editCourseForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!currentEditCourseKey) return;

        var title = qs('editCourseTitle').value.trim();
        var dept = qs('editCourseDept').value;
        var type = qs('editCourseType').value;
        var sem = qs('editSemesterText').value.trim();

        var facultyList = [];
        container.querySelectorAll('.faculty-form-row').forEach(function (r) {
          var fm = getFacultyFromRow(r);
          if (fm.name) {
            facultyList.push(fm);
          }
        });

        var editId = courseIdFor(currentEditCourseKey);
        if (!editId) {
          showToast('Reload the page before editing this course.', '❌');
          return;
        }
        catalogueWrite('/api/admin/academic/courses/' + editId, 'PATCH', {
          title: title,
          course_type: type === 'theory' ? 'theory' : 'lab',
          semester_text: sem,
        }).then(function () {
          return saveFaculty(editId, facultyList);
        }).then(reloadCatalogue).then(function () {
          showToast('Course ' + currentEditCourseKey + ' updated!', '✓');
          auditCatalogueAction('COURSE_UPDATED', { type: 'course', id: currentEditCourseKey }, {
            courseCode: currentEditCourseKey,
            courseTitle: title,
            department: dept,
            courseType: type,
          });
        }).catch(function (err) {
          showToast('Update failed: ' + err.message, '❌');
        });
      });
    }

    // Sub-manager: Add Experiment
    var addExpForm = qs('addExperimentForm');
    if (addExpForm) {
      addExpForm.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!currentEditCourseKey) return;
        var num = qs('newExpNum').value.trim();
        var title = qs('newExpTitle').value.trim();
        if (!num || !title) return;

        var courseKey = currentEditCourseKey;
        var courseId = courseIdFor(courseKey);
        if (!courseId) {
          showToast('Reload the page before adding an experiment.', '❌');
          return;
        }
        catalogueWrite('/api/admin/academic/courses/' + courseId + '/experiments', 'POST', {
          number_text: num,
          title: title,
        }).then(reloadCatalogue).then(function () {
          showToast('Experiment ' + num + ' added!', '✓');
          auditCatalogueAction('EXPERIMENT_CREATED', { type: 'experiment', id: num }, {
            courseCode: courseKey,
            num: num,
            title: title,
          });
          addExpForm.reset();
        }).catch(function (err) {
          showToast('Could not add experiment: ' + err.message, '❌');
        });
      });
    }

    // Sub-manager: Add Assignment
    var addAssignForm = qs('addCourseAssignmentForm');
    if (addAssignForm) {
      addAssignForm.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!currentEditCourseKey) return;
        var num = qs('newAssignNum').value.trim();
        var title = qs('newAssignTitle').value.trim();
        var date = qs('newAssignDate').value;
        if (!num || !title) return;

        var assignId = 'assign_' + Date.now();
        var assignCourseId = courseIdFor(currentEditCourseKey);
        if (!assignCourseId) {
          showToast('Reload the page before adding an assignment.', '❌');
          return;
        }
        catalogueWrite('/api/admin/academic/courses/' + assignCourseId + '/assignments', 'POST', {
          number: num,
          title: title,
          submission_date: date || undefined,
        }).then(reloadCatalogue).then(function () {
          showToast('Assignment ' + num + ' added!', '✓');
          auditCatalogueAction('ASSIGNMENT_CREATED', { type: 'assignment', id: assignId }, {
            courseCode: currentEditCourseKey,
            num: num,
            title: title,
          });
          addAssignForm.reset();
        });
      });
    }
  }

  function editCatalogueItem(code, key, isExperiment) {
    var group = isExperiment ? 'experiments' : 'assignments';
    var original = coursesData[code][group][key];
    var dialog = qs('catalogueItemDialog');
    var form = qs('catalogueItemForm');
    var fields = form.elements;
    var status = form.querySelector('[role="status"]');
    var save = form.querySelector('[type="submit"]');
    qs('itemEditTitle').textContent = isExperiment ? 'Edit experiment' : 'Edit assignment';
    qs('itemDateLabel').hidden = isExperiment;
    fields.number.value = isExperiment ? (original.num || Number(key) + 1) : (original.assignmentNumber || '');
    fields.title.value = isExperiment ? (original.title || original.expTitle || '') : (original.assignmentTitle || '');
    fields.date.value = original.submissionDate || '';
    status.textContent = '';
    save.disabled = false;
    qs('cancelItemEdit').onclick = function () { dialog.close(); };
    dialog.oncancel = function (event) { if (save.disabled) event.preventDefault(); };
    form.onsubmit = async function (event) {
      event.preventDefault();
      var num = fields.number.value.trim();
      var title = fields.title.value.trim();
      if (!num || !title) {
        status.textContent = 'Enter a number and a title.';
        return;
      }
      save.disabled = qs('cancelItemEdit').disabled = true;
      try {
        if (!original.id) throw new Error('Reload the page before editing this item.');
        await catalogueWrite(
          '/api/admin/academic/' + (isExperiment ? 'experiments' : 'assignments') + '/' + original.id,
          'PATCH',
          isExperiment
            ? { number_text: num, title: title }
            : { number: num, title: title, submission_date: fields.date.value || null },
        );
        await reloadCatalogue();
        auditCatalogueAction(isExperiment ? 'EXPERIMENT_UPDATED' : 'ASSIGNMENT_UPDATED',
          { type: isExperiment ? 'experiment' : 'assignment', id: isExperiment ? num : key },
          { courseCode: code, num: num, title: title });
        dialog.close();
        showToast('Changes saved.', '✓');
      } catch (err) {
        status.textContent = err.message;
      } finally {
        save.disabled = qs('cancelItemEdit').disabled = false;
      }
    };
    dialog.showModal();
  }

  function renderCourseExperimentsList(code, exps) {
    var tbody = qs('courseExperimentsList');
    if (!tbody) return;

    var keys = Object.keys(exps || {}).filter(function (key) { return exps[key]; });
    if (!keys.length) {
      tbody.innerHTML = '<tr><td colspan="3" style="text-align: center; color: var(--text-muted);">No experiments added yet. Use form below to add.</td></tr>';
      return;
    }

    var html = '';
    keys.forEach(function (key, index) {
      var exp = exps[key];
      var num = exp.num || (index + 1);
      var title = exp.title || exp.expTitle || 'Experiment ' + num;
      html +=
        '<tr>' +
        '  <td data-label="Exp No"><strong>' + esc(num) + '</strong></td>' +
        '  <td data-label="Experiment Title">' + esc(title) + '</td>' +
        '  <td data-label="Action" style="text-align: right;"><button type="button" class="btn-small-action edit-exp-btn" data-idx="' + esc(key) + '">Edit</button></td>' +
        '</tr>';
    });

    tbody.innerHTML = html;
    tbody.querySelectorAll('.edit-exp-btn').forEach(function (btn) {
      btn.onclick = function () { editCatalogueItem(code, btn.dataset.idx, true); };
    });
  }

  function renderCourseAssignmentsList(code, assignmentsObj) {
    var tbody = qs('courseAssignmentsList');
    if (!tbody) return;

    var keys = Object.keys(assignmentsObj || {});
    if (!keys.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-muted);">No assignments added yet.</td></tr>';
      return;
    }

    var html = '';
    keys.forEach(function (aId) {
      var a = assignmentsObj[aId];
      html +=
        '<tr>' +
        '  <td data-label="No"><strong>' + esc(a.assignmentNumber || '—') + '</strong></td>' +
        '  <td data-label="Assignment Title">' + esc(a.assignmentTitle || 'Untitled') + '</td>' +
        '  <td data-label="Submission Date">' + esc(a.submissionDate || '—') + '</td>' +
        '  <td data-label="Action" style="text-align: right;"><button type="button" class="btn-small-action edit-assign-btn" data-id="' + esc(aId) + '">Edit</button></td>' +
        '</tr>';
    });

    tbody.innerHTML = html;
    tbody.querySelectorAll('.edit-assign-btn').forEach(function (btn) {
      btn.onclick = function () { editCatalogueItem(code, btn.dataset.id, false); };
    });
  }

  // ---- STUDENTS TAB ---------------------------------------------------------
  function renderStudentsCatalog(filterQuery) {
    var container = qs('studentCatalogGrid');
    if (!container) return;

    var keys = Object.keys(studentsData);
    if (!keys.length) {
      container.innerHTML = '<div class="admin-empty-state"><p>No student profiles registered yet. Click "Add Student" to create one.</p></div>';
      return;
    }

    var q = (filterQuery || '').toLowerCase().trim();
    var filtered = keys.filter(function (k) {
      var s = studentsData[k];
      var roll = String(s.studentId || k).toLowerCase();
      var name = (s.fullName || s.name || '').toLowerCase();
      var session = (s.session || '').toLowerCase();
      var dept = (s.department || '').toLowerCase();
      return !q || roll.includes(q) || name.includes(q) || session.includes(q) || dept.includes(q);
    });

    if (!filtered.length) {
      container.innerHTML = '<div class="admin-empty-state"><p>No students matching "' + esc(filterQuery) + '".</p></div>';
      return;
    }

    filtered.sort();
    var html = '';
    filtered.forEach(function (k) {
      var s = studentsData[k];
      var roll = s.studentId || k;
      var name = s.fullName || s.name || 'Unnamed Student';
      var session = s.session || '2023-2024';
      var dept = s.department || 'EEE';

      html +=
        '<div class="catalog-item-card">' +
        '  <div style="display: flex; gap: 14px; align-items: center;">' +
        '    <div class="student-avatar" style="width: 44px; height: 44px; font-size: 18px;">' + esc(name.charAt(0).toUpperCase()) + '</div>' +
        '    <div>' +
        '      <h3 class="item-card-title" style="margin: 0; font-size: 15px;">' + esc(name) + '</h3>' +
        '      <div style="font-size: 12px; color: var(--text-secondary); margin-top: 2px;">' +
        '        <strong>ID: ' + esc(roll) + '</strong> · ' + esc(session) +
        '      </div>' +
        '      <div style="font-size: 11.5px; color: var(--text-muted);">' + esc(dept) + '</div>' +
        '    </div>' +
        '  </div>' +
        '  <div class="item-card-actions">' +
        '    <button type="button" class="btn-small-action edit-student-trigger" data-roll="' + esc(roll) + '"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>Edit</button>' +
        '  </div>' +
        '</div>';
    });

    container.innerHTML = html;

    container.querySelectorAll('.edit-student-trigger').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var roll = this.getAttribute('data-roll');
        openStudentEditor(roll);
      });
    });

  }

  function initAddStudent() {
    var form = qs('addStudentForm');
    if (!form) return;

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var roll = qs('addStudentRoll').value.trim();
      var name = qs('addStudentName').value.trim();
      var dept = qs('addStudentDept').value;
      var session = qs('addStudentSession').value.trim();

      if (!roll || !name) {
        showToast('Please fill in Student Roll and Name', '⚠️');
        return;
      }

      catalogueWrite('/api/admin/academic/students', 'POST', {
        roll: roll,
        full_name: name,
        department_code: departmentCode(dept),
        session_label: session || deriveSession(roll),
      }).then(function () {
        showToast('Student ' + roll + ' saved!', '✓');
        auditCatalogueAction('STUDENT_CREATED', { type: 'student', id: roll }, {
          roll: roll,
          fullName: name,
          department: dept,
        });
        form.reset();
        switchTab('viewStudents');
      }).catch(function (err) {
        showToast('Failed to add student: ' + err.message, '❌');
      });
    });
  }

  function deriveSession(roll) {
    if (!roll || roll.length < 2) return '2023-2024';
    var prefix = roll.substring(0, 2);
    var map = {
      '24': '2023-2024',
      '23': '2022-2023',
      '22': '2021-2022',
      '21': '2020-2021',
      '20': '2019-2020',
      '19': '2018-2019',
      '18': '2017-2018',
    };
    return map[prefix] || '2023-2024';
  }

  function populateStudentSelects() {
    var select = qs('selectStudentToEdit');
    if (!select) return;

    var currentVal = select.value;
    select.innerHTML = '<option value="">Choose a student…</option>';

    var keys = Object.keys(studentsData).sort();
    keys.forEach(function (k) {
      var s = studentsData[k];
      var opt = document.createElement('option');
      opt.value = k;
      opt.textContent = (s.studentId || k) + ' — ' + (s.fullName || s.name || 'Unnamed');
      select.appendChild(opt);
    });

    if (currentVal && studentsData[currentVal]) {
      select.value = currentVal;
    }
  }

  function openStudentEditor(roll) {
    switchTab('editStudent');
    var select = qs('selectStudentToEdit');
    if (select) {
      select.value = roll;
      loadStudentIntoEditForm(roll);
    }
  }

  function loadStudentIntoEditForm(roll) {
    var s = studentsData[roll];
    if (!s) return;
    currentEditStudentKey = roll;

    var form = qs('editStudentForm');
    if (!form) return;
    form.style.display = 'block';

    qs('editStudentRoll').value = s.studentId || roll;
    qs('editStudentName').value = s.fullName || s.name || '';
    qs('editStudentDept').value = s.department || 'Electrical and Electronic Engineering';
    qs('editStudentSession').value = s.session || '';
  }

  function initEditStudent() {
    var select = qs('selectStudentToEdit');
    if (select) {
      select.addEventListener('change', function () {
        if (this.value) {
          loadStudentIntoEditForm(this.value);
        } else {
          var form = qs('editStudentForm');
          if (form) form.style.display = 'none';
        }
      });
    }

    var form = qs('editStudentForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!currentEditStudentKey) return;

        var name = qs('editStudentName').value.trim();
        var dept = qs('editStudentDept').value;
        var session = qs('editStudentSession').value.trim();

        var roll = currentEditStudentKey;
        catalogueWrite('/api/admin/academic/students?q=' + encodeURIComponent(roll), 'GET').then(function (data) {
          var list = (data && data.students) || [];
          var found = null;
          for (var i = 0; i < list.length; i += 1) {
            if (list[i].roll === roll) { found = list[i]; break; }
          }
          if (!found) throw new Error('No student with roll ' + roll + ' was found.');
          return catalogueWrite('/api/admin/academic/students/' + found.id, 'PATCH', {
            full_name: name,
            department_code: departmentCode(dept),
            session_label: session,
          });
        }).then(function () {
          showToast('Student profile updated!', '✓');
          auditCatalogueAction('STUDENT_UPDATED', { type: 'student', id: currentEditStudentKey }, {
            roll: currentEditStudentKey,
            fullName: name,
            department: dept,
          });
        }).catch(function (err) {
          showToast('Update failed: ' + err.message, '❌');
        });
      });
    }

  }

  // ---- GLOBAL ASSIGNMENTS MASTER VIEW ---------------------------------------
  function renderGlobalAssignments(filterQuery) {
    var tbody = qs('globalAssignmentsTableBody');
    if (!tbody) return;

    var rows = [];
    Object.keys(coursesData).forEach(function (cKey) {
      var c = coursesData[cKey];
      if (c.assignments) {
        Object.keys(c.assignments).forEach(function (aId) {
          var a = c.assignments[aId];
          rows.push({
            courseKey: cKey,
            courseCode: c.courseCode || cKey,
            assignId: aId,
            assignNum: a.assignmentNumber || '—',
            assignTitle: a.assignmentTitle || 'Untitled',
            subDate: a.submissionDate || '—',
          });
        });
      }
    });

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 30px;">No assignments configured across any course.</td></tr>';
      return;
    }

    var q = (filterQuery || '').toLowerCase().trim();
    var filtered = rows.filter(function (r) {
      return !q || r.courseCode.toLowerCase().includes(q) || r.assignTitle.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 30px;">No assignments matching "' + esc(filterQuery) + '".</td></tr>';
      return;
    }

    var html = '';
    filtered.forEach(function (r) {
      html +=
        '<tr>' +
        '  <td data-label="Course"><span class="item-code-badge">' + esc(r.courseCode) + '</span></td>' +
        '  <td data-label="No"><strong>' + esc(r.assignNum) + '</strong></td>' +
        '  <td data-label="Title">' + esc(r.assignTitle) + '</td>' +
        '  <td data-label="Submission Date">' + esc(r.subDate) + '</td>' +
        '  <td data-label="Action" style="text-align: right;"><button type="button" class="btn-small-action edit-global-assign-btn" data-course="' + esc(r.courseKey) + '" data-assign="' + esc(r.assignId) + '">Edit</button></td>' +
        '</tr>';
    });

    tbody.innerHTML = html;
    tbody.querySelectorAll('.edit-global-assign-btn').forEach(function (btn) {
      btn.onclick = function () { editCatalogueItem(btn.dataset.course, btn.dataset.assign, false); };
    });
  }

  // ---- SEARCH BINDINGS ------------------------------------------------------
  function initSearch() {
    var courseInput = qs('courseSearchInput');
    if (courseInput) {
      courseInput.addEventListener('input', function () {
        renderCoursesCatalog(this.value);
      });
    }

    var studentInput = qs('studentSearchInput');
    if (studentInput) {
      studentInput.addEventListener('input', function () {
        renderStudentsCatalog(this.value);
      });
    }

    var globalAssignInput = qs('globalAssignmentSearchInput');
    if (globalAssignInput) {
      globalAssignInput.addEventListener('input', function () {
        renderGlobalAssignments(this.value);
      });
    }
  }

  // ---- Coverpage Admin Gate -------------------------------------------------
  /*
     Two admin surfaces, deliberately separate:

       admin.html   — the coverpage admin. Adds and edits courses, experiments,
                      assignments and students through the shared catalogue.
       console.html — the project admin. Money, wallets, users. One account only.

     Every save goes to the LabDDB API with the signed-in identity attached, and the
     API is what decides: an account without the admin role is refused there, not
     here. Deleting is not offered at all — that belongs to the master admin panel.
  */
  function lockScreen(title, message, actionLabel, onAction) {
    var host = qs('adminLock');
    if (!host) return;
    host.hidden = false;
    host.innerHTML =
      '<div class="admin-lock-card">' +
      '<div class="admin-lock-icon">🔒</div>' +
      '<h2>' + esc(title) + '</h2>' +
      '<p>' + esc(message) + '</p>' +
      (actionLabel
        ? '<button type="button" class="btn btn-primary" id="adminLockBtn">' + esc(actionLabel) + '</button>'
        : '') +
      '</div>';
    var btn = qs('adminLockBtn');
    if (btn && onAction) btn.onclick = onAction;
  }

  function unlockScreen() {
    var host = qs('adminLock');
    if (host) {
      host.hidden = true;
      host.innerHTML = '';
    }
  }

  /** No writes from this panel any more: sign-in alone unlocks the view. */
  function checkCatalogueAuth() {
    var auth = global.LabDDB && global.LabDDB.auth;
    if (!auth || !auth.isConfigured()) {
      unlockScreen();
      return Promise.resolve(null);
    }
    return auth.whenReady().then(function () {
      unlockScreen();
      return null;
    });
  }

  // ---- BOOTSTRAP ------------------------------------------------------------
  var booted = false;

  function boot() {
    if (booted) return;
    booted = true;
    populateAllDepartmentSelects();
    initCatalogue();
    initAddCourse();
    initEditCourse();
    initAddStudent();
    initEditStudent();
    initSearch();

    if (global.LabDDB && global.LabDDB.auth) {
      global.LabDDB.auth.onChange(function () {
        checkCatalogueAuth();
      });
    }
    checkCatalogueAuth();
  }

  function init() {
    initTheme();
    initTabs();
    boot();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})(window);

