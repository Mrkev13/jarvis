"""Modely osobních projektů (MRK-234). Migrace 0051 (číslo se před PR srovná s head v main).

Projekt = název, stav (active/done), volitelný termín a cíl, poznámka. Milníky patří projektu. Úkoly se jen
odkazují (`project_task_links`) – úkol zůstává v modulu Úkoly a archivace projektu ho nemaže ani nemění.
Postup se nikde neukládá: počítá ho `service.progress` z hotových milníků a úkolů.
"""
from __future__ import annotations

from sqlalchemy import CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint

from database import Base
from time_utils import utc_now


class PersonalProject(Base):
    __tablename__ = "personal_projects"
    __table_args__ = (CheckConstraint("status IN ('active', 'done')", name="ck_personal_projects_status"),)

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(200), nullable=False)
    status = Column(String(20), nullable=False, default="active")
    due_on = Column(Date, nullable=True)                      # pražský den termínu
    note = Column(Text, nullable=True)
    goal_id = Column(Integer, ForeignKey("goals.id", ondelete="SET NULL"), nullable=True, index=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)
    completed_at = Column(DateTime, nullable=True)
    archived_at = Column(DateTime, nullable=True)


class ProjectMilestone(Base):
    __tablename__ = "project_milestones"

    id = Column(Integer, primary_key=True, index=True)
    project_id = Column(Integer, ForeignKey("personal_projects.id", ondelete="CASCADE"), nullable=False, index=True)
    title = Column(String(200), nullable=False)
    due_on = Column(Date, nullable=True)
    position = Column(Integer, nullable=False, default=0)
    done_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, nullable=False, default=utc_now)
    updated_at = Column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)


class ProjectTaskLink(Base):
    __tablename__ = "project_task_links"
    __table_args__ = (UniqueConstraint("task_id", name="uq_project_task_links_task"),)  # úkol patří max. 1 projektu

    id = Column(Integer, primary_key=True, index=True)
    project_id = Column(Integer, ForeignKey("personal_projects.id", ondelete="CASCADE"), nullable=False, index=True)
    task_id = Column(Integer, ForeignKey("personal_tasks.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime, nullable=False, default=utc_now)
